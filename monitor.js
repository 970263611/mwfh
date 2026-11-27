/**
 * 渲染进程键鼠事件采集器（主控端）
 * 监听 video 元素上的键鼠事件，量化后通过 RTC 数据通道发送给被控端
 *
 * 传输优化：
 *   1. 坐标量化为 0..65535 整数（qx/qy），1920 宽下每级 0.029px，JSON 更短、无浮点误差；
 *   2. 尾随节流：窗口内只保留最新坐标，窗口结束必发，快速甩动不丢最终落点；
 *   3. 单调序号 s：被控端丢弃重复/乱序事件，杜绝位置回退；
 *   4. 缓存 boundingRect：mousemove 不再每帧触发 layout 重排。
 */

const QMAX = 65535

function quantize(v) {
    return Math.max(0, Math.min(QMAX, Math.round(v * QMAX)))
}

class RenderInputCapture {
    constructor(options = {}) {
        // 节流和最小移动距离配置
        this.throttleDelay = options.throttle ?? 12          // 默认约 83fps
        this.minMoveDelta = options.minDelta ?? 0.0005       // 量化后约 1 像素，过滤亚像素抖动
        this.lastThrottleTime = 0
        this.pending = null                                  // 窗口内待发送的最新事件
        this.flushTimer = null
        this.seq = 0                                         // 单调序号
        this.cache = {x: -999, y: -999}
        this.pressedButtons = new Set()              // 记录已按下但未抬起的鼠标键
        this.handlers = new Map()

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
            this.#sendImmediate({t: 'releaseAll', s: ++this.seq})
        }
        window.addEventListener('blur', this.handleBlur)
    }

    /** 更新被控端屏幕分辨率（收到 answer 后调用） */
    updateRemoteScreen(w, h) {
        this.remoteScreen.width = w
        this.remoteScreen.height = h
        this.targetAspect = w / h
        if (!this.videoEl.videoWidth || !this.videoEl.videoHeight) this.displayAspect = this.targetAspect
        this.updateViewport()
    }

    /**
     * 更新视口、缓存矩形并计算 object-fit:contain 黑边。
     * 缓存 rect 后 mousemove 不再逐帧触发 getBoundingClientRect 重排。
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

    /** 立即发送：先冲刷待发移动，保证点击坐标不会被后到的 move 覆盖 */
    #sendImmediate(raw) {
        this.#flush()
        rtcDcSendMessage(raw)
    }

    /** 尾随节流：窗口内覆盖旧值，窗口到点发送最新值 */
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

    /** 归一化坐标（0~1），扣除黑边；用缓存矩形避免逐帧重排 */
    #getNormalizedPos(e) {
        const w = this.displayArea.width || 1
        const h = this.displayArea.height || 1
        const relX = e.clientX - this.rectLeft - this.displayArea.offsetX
        const relY = e.clientY - this.rectTop - this.displayArea.offsetY
        return {
            x: Math.max(0, Math.min(1, relX / w)),
            y: Math.max(0, Math.min(1, relY / h))
        }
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
            this.#sendThrottled({t: 'move', qx: quantize(x), qy: quantize(y), s: ++this.seq})
        }
        this.videoEl.addEventListener('mousemove', onMouseMove)
        this.handlers.set('mousemove', onMouseMove)

        const onMouseDown = (e) => {
            e.preventDefault()
            // 上一次点击若在视频外释放，up 会丢失，被控端按钮永久保持按下，
            // 之后所有 mousedown 都不再产生新点击。按下前先补发残留 up。
            for (const btn of this.pressedButtons) {
                this.#sendImmediate({t: 'up', b: btn, s: ++this.seq})
            }
            this.pressedButtons.clear()
            const {x, y} = this.#getNormalizedPos(e)
            this.videoEl.focus()
            this.pressedButtons.add(e.button)
            this.#sendImmediate({t: 'down', b: e.button, qx: quantize(x), qy: quantize(y), s: ++this.seq})
        }
        this.videoEl.addEventListener('mousedown', onMouseDown)
        this.handlers.set('mousedown', onMouseDown)

        // mouseup 必须挂在 window：鼠标移出视频区域再释放时 video 收不到 up。
        // up 不带坐标，避免视频外释放被 clamp 到边缘导致被控端光标跳到屏幕角落。
        const onMouseUp = (e) => {
            if (!this.pressedButtons.has(e.button)) return
            e.preventDefault()
            this.pressedButtons.delete(e.button)
            this.#sendImmediate({t: 'up', b: e.button, s: ++this.seq})
        }
        window.addEventListener('mouseup', onMouseUp)
        this.handlers.set('mouseup', onMouseUp)

        const onWheel = (e) => {
            e.preventDefault()
            this.#sendThrottled({t: 'wheel', dy: e.deltaY, s: ++this.seq})
        }
        this.videoEl.addEventListener('wheel', onWheel, {passive: false})
        this.handlers.set('wheel', onWheel)

        const onContextMenu = (e) => e.preventDefault()
        this.videoEl.addEventListener('contextmenu', onContextMenu)
        this.handlers.set('contextmenu', onContextMenu)

        const onKeyDown = (e) => {
            if (e.repeat) return
            if (e.code !== 'Escape') e.preventDefault()
            this.#sendImmediate({t: 'kd', c: e.code, mod: this.#getModMask(e), s: ++this.seq})
        }
        this.videoEl.addEventListener('keydown', onKeyDown)
        this.handlers.set('keydown', onKeyDown)

        const onKeyUp = (e) => {
            if (e.code !== 'Escape') e.preventDefault()
            this.#sendImmediate({t: 'ku', c: e.code, mod: this.#getModMask(e), s: ++this.seq})
        }
        this.videoEl.addEventListener('keyup', onKeyUp)
        this.handlers.set('keyup', onKeyUp)
    }

    destroy() {
        // 断开前释放被控端所有按键，避免按住键时断开导致对端按键卡死
        this.#sendImmediate({t: 'releaseAll', s: ++this.seq})
        if (this.flushTimer) clearTimeout(this.flushTimer)
        this.flushTimer = null
        this.pending = null
        for (const [eventName, handler] of this.handlers) {
            const target = eventName === 'mouseup' ? window : this.videoEl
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
    if (!capture) {
        capture = new RenderInputCapture({
            videoEl: videoDom,
            remoteW,
            remoteH,
            throttle: 12,
            minDelta: 0.0005
        })
        AppLog.success('INPUT', '键鼠监听已开启')
    }
}

function updateRemoteDisplay(w, h) {
    if (capture) capture.updateRemoteScreen(w, h)
}

function monitorDestroy() {
    if (capture) {
        capture.destroy()
        capture = null
        AppLog.success('INPUT', '键鼠监听已关闭')
    }
}
