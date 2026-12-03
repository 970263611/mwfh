/**
 * 渲染进程键鼠事件采集器（主控端）
 * 由 monitorStart 创建，监听 video 元素上的键鼠事件，经 rtcDcSendMessage 发送给被控端。
 *
 * 当前行为：
 *   1. 坐标量化为 0..65535 整数（qx/qy），1920 宽下每级 0.029px，载荷更短且无浮点误差；
 *   2. 尾随节流：窗口内只保留最新坐标，窗口到点必发，快速甩动保留最终落点；
 *   3. 单调序号 s：被控端据此丢弃重复/乱序事件，位置不会回退；
 *   4. 缓存 boundingRect：mousemove 直接复用矩形，不逐帧触发 layout 重排。
 */

const QMAX = 65535

function quantize(v) {
    return Math.max(0, Math.min(QMAX, Math.round(v * QMAX)))
}

class ScreenInputTracker {
    constructor(options = {}) {
        // 节流窗口与最小移动距离，由 monitorStart 的 options 传入
        this.throttleDelay = options.throttle ?? 12          // 默认约 83fps 的发送频率
        this.minMoveDelta = options.minDelta ?? 0.0005       // 量化后约 1 像素，作为亚像素抖动阈值
        this.lastThrottleTime = 0
        this.pending = null                                  // 节流窗口内暂存的最新一条事件
        this.flushTimer = null
        this.seq = 0                                         // 全局单调递增的事件序号，供对端去重与排序
        this.cache = {x: -999, y: -999}
        this.hasPointer = false                          // 是否已经收到过有效画面内坐标
        // mousemove 每秒约 83 次，归一化结果复用同一对象，减少短命对象分配
        this.norm = {x: 0, y: 0}
        this.pressedButtons = new Set()              // 当前按下且尚未抬起的鼠标键集合，决定哪些 up 需要补发
        this.handlers = new Map()
        // 本次控制会话操作统计：点击/按键/滚轮与会话起点，供断开时留痕
        this.stats = {startedAt: Date.now(), down: 0, up: 0, kd: 0, ku: 0, wheel: 0}

        this.videoEl = options.videoEl
        if (!this.videoEl) throw new Error('必须传入远程预览video DOM元素')

        this.viewWidth = 0
        this.viewHeight = 0
        this.rectLeft = 0
        this.rectTop = 0
        this.displayArea = {offsetX: 0, offsetY: 0, width: 0, height: 0}

        this.remoteScreen = {
            width: options.remoteW ?? 1920,
            height: options.remoteH ?? 1080
        }
        this.targetAspect = this.remoteScreen.width / this.remoteScreen.height
        this.displayAspect = this.targetAspect

        this.updateViewport()
        this.handleResize = () => this.updateViewport()
        window.addEventListener('resize', this.handleResize)
        this.handleMetadata = () => this.updateViewport()
        this.videoEl.addEventListener('loadedmetadata', this.handleMetadata)
        this.#bindAllEvents()
        this.videoEl.focus()
        this.handleBlur = () => {
            this.pressedButtons.clear()
            this.#sendImmediate({t: 'releaseAll', ts: Date.now(), s: ++this.seq})
        }
        window.addEventListener('blur', this.handleBlur)
    }

    /** 由 updateRemoteDisplay 调用，同步被控端屏幕分辨率并重算目标宽高比与显示区域 */
    updateRemoteScreen(w, h) {
        this.remoteScreen.width = w
        this.remoteScreen.height = h
        this.targetAspect = w / h
        if (!this.videoEl.videoWidth || !this.videoEl.videoHeight) this.displayAspect = this.targetAspect
        this.updateViewport()
    }

    /**
     * 读取 video 元素的 boundingRect 并缓存，按 object-fit:contain 计算实际显示区域与黑边偏移。
     * 由 resize、loadedmetadata 以及被控端分辨率更新触发；mousemove 复用缓存矩形，不逐帧读取布局。
     */
    updateViewport() {
        const rect = this.videoEl.getBoundingClientRect()
        this.rectLeft = rect.left
        this.rectTop = rect.top
        this.viewWidth = rect.width
        this.viewHeight = rect.height

        const vw = this.videoEl.videoWidth || 0
        const vh = this.videoEl.videoHeight || 0
        this.displayAspect = (vw > 0 && vh > 0) ? vw / vh : this.targetAspect

        const viewAspect = this.viewWidth / this.viewHeight
        if (viewAspect > this.displayAspect) {
            this.displayArea.height = this.viewHeight
            this.displayArea.width = this.viewHeight * this.displayAspect
            this.displayArea.offsetX = (this.viewWidth - this.displayArea.width) / 2
            this.displayArea.offsetY = 0
        } else {
            this.displayArea.width = this.viewWidth
            this.displayArea.height = this.viewWidth / this.displayAspect
            this.displayArea.offsetX = 0
            this.displayArea.offsetY = (this.viewHeight - this.displayArea.height) / 2
        }
    }

    /** 立即发送：先冲刷节流窗口内的待发移动，再发本条事件。
     * move 已分流到不可靠通道，冲刷只为让待发移动不晚于本次点击产生；
     * 点击落点由 down/up 自带坐标在注入端重定位保证，不依赖跨通道到达顺序 */
    #sendImmediate(raw) {
        this.#flush()
        rtcDcSendMessage(raw)
    }

    /** 尾随节流：窗口内持续覆盖待发事件，窗口到点只发送最新一条，降低发送频率 */
    #sendThrottled(raw) {
        this.pending = raw
        if (this.flushTimer) return
        const elapsed = Date.now() - this.lastThrottleTime
        this.flushTimer = setTimeout(() => this.#flush(), Math.max(0, this.throttleDelay - elapsed))
    }

    #flush() {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (!this.pending) return
        this.lastThrottleTime = Date.now()
        const raw = this.pending
        this.pending = null
        rtcDcSendMessage(raw)
    }

    /** 将鼠标位置扣掉黑边后归一化到 0~1；矩形取自缓存，不逐帧读取布局 */
    #getNormalizedPos(e) {
        const w = this.displayArea.width || 1
        const h = this.displayArea.height || 1
        const relX = e.clientX - this.rectLeft - this.displayArea.offsetX
        const relY = e.clientY - this.rectTop - this.displayArea.offsetY
        this.norm.x = Math.max(0, Math.min(1, relX / w))
        this.norm.y = Math.max(0, Math.min(1, relY / h))
        return this.norm
    }

    #getModMask(e) {
        let mask = 0
        if (e.ctrlKey) mask |= 1
        if (e.shiftKey) mask |= 2
        if (e.altKey) mask |= 4
        if (e.metaKey) mask |= 8
        return mask
    }

    #bindAllEvents() {
        const onMouseMove = (e) => {
            e.preventDefault()
            const {x, y} = this.#getNormalizedPos(e)
            if (Math.abs(x - this.cache.x) < this.minMoveDelta &&
                Math.abs(y - this.cache.y) < this.minMoveDelta) return
            this.cache.x = x
            this.cache.y = y
            this.hasPointer = true
            this.#sendThrottled({t: 'move', qx: quantize(x), qy: quantize(y), s: ++this.seq})
        }
        this.videoEl.addEventListener('mousemove', onMouseMove)
        this.handlers.set('mousemove', onMouseMove)

        const onMouseDown = (e) => {
            e.preventDefault()
            const {x, y} = this.#getNormalizedPos(e)
            this.cache.x = x
            this.cache.y = y
            this.hasPointer = true
            const qx = quantize(x)
            const qy = quantize(y)
            // 按下前先补发所有未抬起的按钮的 up，使被控端按键状态与本地集合同步，
            // 再清空集合并记录本次按下的按钮。
            // detail 是浏览器原生点击计数（单击 1、双击第二下 2），透传给被控端
            // 作为系统双击判定的直接信号，避免靠网络到达时间或落点距离猜测。
            for (const btn of this.pressedButtons) {
                this.#sendImmediate({t: 'up', b: btn, qx, qy, d: e.detail, ts: Date.now(), s: ++this.seq})
            }
            this.pressedButtons.clear()
            this.videoEl.focus()
            this.pressedButtons.add(e.button)
            this.stats.down++
            this.#sendImmediate({t: 'down', b: e.button, qx, qy, d: e.detail, ts: Date.now(), s: ++this.seq})
        }
        this.videoEl.addEventListener('mousedown', onMouseDown)
        this.handlers.set('mousedown', onMouseDown)

        // mouseup 监听挂在 window：鼠标移出视频区域后释放仍能被捕获。
        // up 携带最后有效画面坐标，释放后把被控端光标拉回主控端位置；
        // 鼠标已移出视频时沿用缓存坐标，不按窗口外坐标 clamp 到边缘。
        // 不以前一次是否按下为门控：窗口失焦时 pressedButtons 已被清空，
        // 若此时吞掉 mouseup，被控端会残留按下态导致后续点击全部失效；
        // 对未按下的键多发一次 up 是幂等的，能顺带清掉残留状态。
        const onMouseUp = (e) => {
            e.preventDefault()
            this.pressedButtons.delete(e.button)
            const qx = this.hasPointer ? quantize(this.cache.x) : undefined
            const qy = this.hasPointer ? quantize(this.cache.y) : undefined
            this.#sendImmediate({t: 'up', b: e.button, qx, qy, d: e.detail, ts: Date.now(), s: ++this.seq})
        }
        window.addEventListener('mouseup', onMouseUp)
        this.handlers.set('mouseup', onMouseUp)

        const onWheel = (e) => {
            e.preventDefault()
            this.stats.wheel++
            this.#sendThrottled({t: 'wheel', dy: e.deltaY, s: ++this.seq})
        }
        this.videoEl.addEventListener('wheel', onWheel, {passive: false})
        this.handlers.set('wheel', onWheel)

        // 右键菜单拦截挂到 window：视频黑边、工具栏等 video 之外的区域同样不能弹出
        // 浏览器原生菜单。原生菜单会抢走窗口焦点，触发 handleBlur 向被控端发 releaseAll，
        // 表现为右键之后所有输入卡死。
        const onContextMenu = (e) => e.preventDefault()
        window.addEventListener('contextmenu', onContextMenu)
        this.handlers.set('contextmenu', onContextMenu)

        const onKeyDown = (e) => {
            if (e.repeat) return
            if (e.code !== 'Escape') e.preventDefault()
            this.stats.kd++
            this.#sendImmediate({t: 'kd', c: e.code, mod: this.#getModMask(e), ts: Date.now(), s: ++this.seq})
        }
        this.videoEl.addEventListener('keydown', onKeyDown)
        this.handlers.set('keydown', onKeyDown)

        const onKeyUp = (e) => {
            if (e.code !== 'Escape') e.preventDefault()
            this.stats.ku++
            this.#sendImmediate({t: 'ku', c: e.code, mod: this.#getModMask(e), ts: Date.now(), s: ++this.seq})
        }
        this.videoEl.addEventListener('keyup', onKeyUp)
        this.handlers.set('keyup', onKeyUp)
    }

    destroy() {
        // 断开前先向被控端发送 releaseAll，保证对端不会残留按下状态的按键
        this.#sendImmediate({t: 'releaseAll', ts: Date.now(), s: ++this.seq})
        if (this.flushTimer) clearTimeout(this.flushTimer)
        this.flushTimer = null
        this.pending = null
        for (const [eventName, handler] of this.handlers) {
            const target = (eventName === 'mouseup' || eventName === 'contextmenu') ? window : this.videoEl
            target.removeEventListener(eventName, handler)
        }
        this.handlers.clear()
        window.removeEventListener('resize', this.handleResize)
        window.removeEventListener('blur', this.handleBlur)
        this.videoEl.removeEventListener('loadedmetadata', this.handleMetadata)
    }
}

let capture = null

function monitorStart(videoDom, remoteW = 1920, remoteH = 1080) {
    // 每次启动先校验 video 元素：若与当前实例绑定的元素不同，则销毁该实例后重建，
    // 使监听器始终绑定在当前视频元素上；元素一致时直接复用，不重复注册。
    if (capture && capture.videoEl !== videoDom) monitorDestroy()
    if (!capture) {
        capture = new ScreenInputTracker({
            videoEl: videoDom,
            remoteW,
            remoteH,
            throttle: 12,
            minDelta: 0.0005
        })
    }
}

function updateRemoteDisplay(w, h) {
    if (capture) capture.updateRemoteScreen(w, h)
}

/** 本次控制会话的操作统计快照；未在控制时返回 null */
function monitorSummary() {
    if (!capture) return null
    return {...capture.stats, endedAt: Date.now()}
}

function monitorDestroy() {
    if (capture) {
        capture.destroy()
        capture = null
    }
}
