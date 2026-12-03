// 原生无光标帧的接收槽位：回调只覆盖待解帧，消费循环按序取走最新一帧。
// 解码速度跟不上采集帧率时槽位被新帧覆盖，过时帧直接丢弃——
// 画面滞后收敛为单帧解码耗时，不再随时间累积成幻灯片。
let pendingFrameData = null
let consumingFrames = false
// 采集画布引用：消费循环与首帧超时清理共用
const nativeCanvas = {el: null, sized: false}

// 采集健康状态与等待者：回调只注册一次，启动门控和运行期回退共用同一出口。
let captureHealthState = ''
let captureHealthResolver = null
let nativeHealthHandler = null

// 会话期系统采集回退：主源在云桌面/虚拟显卡下输出黑帧时改用 getDisplayMedia。
let videoSender = null
let systemFallbackStream = null
let systemFallbackActive = false
let runtimeFallbackHandler = null

// 黑屏排查日志标记：渲染层按这个关键字过滤即可看到采集/解码/回退全过程。
const VIDEO_DEBUG_TAG = '[VIDEO-DEBUG 2026-12-03-1404]'
let decodedFrameCount = 0
let lastDecodeLogAt = 0
let lastDecodeErrorAt = 0

/** 轨道摘要：把 id/状态/静音/实际分辨率打进日志，区分"没轨道"和"轨道黑" */
function trackDebug(track) {
    if (!track) return 'null'
    let settings = ''
    try {
        settings = JSON.stringify(typeof track.getSettings === 'function' ? track.getSettings() : {})
    } catch (e) {
        settings = '{}'
    }
    return `${track.kind || '?'}:${track.id || '?'}:${track.readyState || '?'}:muted=${!!track.muted}:${settings}`
}

/**
 * 帧消费循环（最新帧胜出）：取走槽位中的最新帧解码绘制。
 * createImageBitmap 在工作线程解码，比 Image.decode 少走加载管线、不占主线程；
 * 单帧解码失败仅跳过该帧，循环继续消费后续帧。
 */
async function consumeNativeFrameLoop() {
    if (consumingFrames) return
    consumingFrames = true
    try {
        while (pendingFrameData !== null) {
            const data = pendingFrameData
            pendingFrameData = null
            const bitmap = await createImageBitmap(new Blob([data], {type: 'image/jpeg'}))
            const bitmapW = bitmap.width
            const bitmapH = bitmap.height
            if (!nativeCanvas.sized) {
                nativeCanvas.el.width = bitmapW
                nativeCanvas.el.height = bitmapH
                nativeCanvas.sized = true
            }
            nativeCanvas.ctx.drawImage(bitmap, 0, 0, nativeCanvas.el.width, nativeCanvas.el.height)
            bitmap.close()
            decodedFrameCount++
            const now = Date.now()
            if (decodedFrameCount <= 5 || now - lastDecodeLogAt >= 5000) {
                lastDecodeLogAt = now
                AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 渲染层解码帧 #${decodedFrameCount}` +
                    ` bytes=${data.length} bitmap=${bitmapW}x${bitmapH}` +
                    ` canvas=${nativeCanvas.el.width}x${nativeCanvas.el.height}`)
            }
        }
    } catch (e) {
        const now = Date.now()
        if (now - lastDecodeErrorAt >= 3000) {
            lastDecodeErrorAt = now
            AppLog.error('RTC', `${VIDEO_DEBUG_TAG} 帧解码失败：${e.message}`)
        }
    } finally {
        consumingFrames = false
        // 关闭循环前若又有新帧到达，重新拉起消费，不漏最后一帧
        if (pendingFrameData !== null) consumeNativeFrameLoop()
    }
}

/** 关闭原生无光标采集：清空帧槽位、断帧与健康回调并停掉 helper 子进程 */
function stopNativeCapture() {
    AppLog.info('RTC', `${VIDEO_DEBUG_TAG} stopNativeCapture：已解码 ${decodedFrameCount} 帧，健康状态=${captureHealthState || '-'}`)
    pendingFrameData = null
    captureHealthState = ''
    captureHealthResolver = null
    nativeHealthHandler = null
    if (window.ea && typeof window.ea.onNativeFrame === 'function') {
        window.ea.onNativeFrame(null)   // 清空帧回调，helper 停止前不再绘制
    }
    if (window.ea && typeof window.ea.onCaptureHealth === 'function') {
        window.ea.onCaptureHealth(null) // 清空健康回调，迟到通知不再影响新会话
    }
    if (window.ea && typeof window.ea.nativeCaptureStop === 'function') {
        window.ea.nativeCaptureStop()
    }
}

/**
 * 统一处理主进程采集健康通知。启动门控与运行期回退共用这一个回调，
 * 避免覆盖注册导致黑帧通知丢失。
 */
function handleCaptureHealth(kind) {
    if (!nativeHealthHandler) {
        AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 健康通知被忽略：回调已清空，kind=${kind}`)
        return
    }
    captureHealthState = kind
    AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 渲染层收到健康通知：${kind}，门控等待=${!!captureHealthResolver}`)
    if (kind === 'black-frames') {
        pendingFrameData = null
        if (captureHealthResolver) captureHealthResolver(kind)
        switchToSystemCapture('抓屏输出全黑')
    } else if (kind === 'ok' && captureHealthResolver) {
        captureHealthResolver(kind)
    }
}

/** 等待启动健康结论：黑帧立即失败，超时按可用处理，不让健康探测卡住建连 */
function waitCaptureHealth(timeoutMs) {
    return new Promise((resolve, reject) => {
        let settled = false
        let timer = null
        const reason = '抓屏输出全黑（云桌面/虚拟显卡可能阻止 GDI 采集）'
        const finish = (ok) => {
            if (settled) return
            settled = true
            if (timer) clearTimeout(timer)
            captureHealthResolver = null
            AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 启动健康门控结束：ok=${ok ? 1 : 0}` +
                ` state=${captureHealthState || '-'} fallback=${systemFallbackActive ? 1 : 0}` +
                ` 已解码=${decodedFrameCount}`)
            if (ok) resolve()
            else reject(new Error(reason))
        }
        captureHealthResolver = (kind) => {
            if (kind === 'black-frames') finish(false)
            else if (kind === 'ok') finish(true)
        }
        timer = setTimeout(() => finish(true), timeoutMs)
        if (systemFallbackActive || captureHealthState === 'black-frames') finish(false)
        else if (captureHealthState === 'ok') finish(true)
    })
}

/** 系统采集：先请求 cursor never，失败或无效轨道再走无约束兜底 */
async function systemDisplayStream() {
    AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 系统采集尝试 1：cursor=never frameRate=30`)
    try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
            video: {
                frameRate: {ideal: 30, max: 30},
                cursor: 'never'
            },
            audio: false
        })
        const tracks = stream ? stream.getVideoTracks() : []
        AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 系统采集尝试 1 返回：轨道数=${tracks.length}` +
            ` ${tracks.map(trackDebug).join(' | ')}`)
        if (tracks.length > 0) return stream
        if (stream) stream.getTracks().forEach(t => t.stop())
        AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 系统采集尝试 1 没有视频轨`)
    } catch (err) {
        AppLog.error('RTC', `${VIDEO_DEBUG_TAG} 系统采集尝试 1 失败：${err.name || ''} ${err.message}`)
    }
    AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 系统采集尝试 2：无 cursor 约束，3840x2160/30fps 兜底`)
    const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
            frameRate: {ideal: 30, max: 30},
            width: {ideal: 3840},
            height: {ideal: 2160}
        },
        audio: false
    })
    const tracks = stream ? stream.getVideoTracks() : []
    AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 系统采集尝试 2 返回：轨道数=${tracks.length}` +
        ` ${tracks.map(trackDebug).join(' | ')}`)
    return stream
}

/** 运行中切到系统采集：停主源、替换发送轨道，画面先保住可见 */
function switchToSystemCapture(reason) {
    if (systemFallbackActive) {
        AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 系统采集回退已激活，忽略重复触发：${reason}`)
        return
    }
    systemFallbackActive = true
    AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 触发系统采集回退：${reason}，运行期换轨器=${typeof runtimeFallbackHandler === 'function'}`)
    stopNativeCapture()
    if (typeof runtimeFallbackHandler !== 'function') return
    Promise.resolve(runtimeFallbackHandler(reason)).catch(err => {
        AppLog.error('RTC', `${VIDEO_DEBUG_TAG} 运行中切换系统采集失败：${err.message}`)
    })
}

/**
 * 采集屏幕视频轨：主源为无光标 GDI 链路（BitBlt → JPEG → canvas →
 * captureStream），源头无光标即光标擦除；启动健康判定发现抓屏全黑
 * （云桌面/虚拟显卡挡住 GDI）时自动改走 Chromium 系统采集（cursor:'never'
 * 为尽力而为约束，crbug 394133543 未实现的平台画面带光标，可用性优先）。
 * @returns {Promise<MediaStream>} 含视频轨的流
 */
async function captureScreenStream() {
    const ea = window.ea
    const nativeReady = !!(ea && typeof ea.nativeCaptureStart === 'function' &&
        typeof ea.onNativeFrame === 'function' && typeof ea.onCaptureHealth === 'function')
    AppLog.info('RTC', `${VIDEO_DEBUG_TAG} captureScreenStream 开始：ea=${!!ea}` +
        ` start=${!!(ea && typeof ea.nativeCaptureStart === 'function')}` +
        ` frameCb=${!!(ea && typeof ea.onNativeFrame === 'function')}` +
        ` healthCb=${!!(ea && typeof ea.onCaptureHealth === 'function')} nativeReady=${nativeReady}`)
    systemFallbackActive = false
    // 主源：无光标 GDI 链路。健康回调缺失时直接走系统采集，避免黑帧无人判定。
    if (nativeReady) {
        // 先建画布并挂回调，再启动采集：早期首帧与健康结论不会在注册前丢掉。
        // 离屏画布 + 最新帧槽位解码（见 consumeNativeFrameLoop）：
        // 首帧确定画布尺寸，后续帧按同尺寸绘制，画面始终追最新帧。
        nativeCanvas.el = document.createElement('canvas')
        nativeCanvas.ctx = nativeCanvas.el.getContext('2d')
        nativeCanvas.sized = false
        captureHealthState = ''
        ea.onNativeFrame((data) => {
            pendingFrameData = data
            consumeNativeFrameLoop()
        })
        // 健康回调只注册一次：启动门控与运行期回退共用，不再互相覆盖。
        nativeHealthHandler = handleCaptureHealth
        ea.onCaptureHealth(nativeHealthHandler)
        AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 帧/健康回调已注册，准备启动原生采集`)

        let ok = false
        try { ok = await ea.nativeCaptureStart() } catch (e) {
            AppLog.error('RTC', `${VIDEO_DEBUG_TAG} 原生采集启动异常：${e.message}`)
            ok = false
        }
        AppLog.info('RTC', `${VIDEO_DEBUG_TAG} nativeCaptureStart 返回=${ok}`)
        if (!ok) {
            AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 无光标采集未启用，画面走系统采集`)
            stopNativeCapture()
        } else {
            try {
                // 等首帧到达并完成绘制，确保 captureStream 拿到有效画面
                await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => {
                        AppLog.error('RTC', `${VIDEO_DEBUG_TAG} 原生采集首帧超时：已解码=${decodedFrameCount}` +
                            ` canvas=${nativeCanvas.el.width}x${nativeCanvas.el.height} health=${captureHealthState || '-'}`)
                        reject(new Error('原生采集首帧超时'))
                    }, 8000)
                    const check = () => {
                        if (systemFallbackActive) {
                            clearTimeout(timer)
                            reject(new Error('抓屏输出全黑（云桌面/虚拟显卡可能阻止 GDI 采集）'))
                            return
                        }
                        if (nativeCanvas.sized) { clearTimeout(timer); resolve() }
                        else requestAnimationFrame(check)
                    }
                    check()
                })
                AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 首帧就绪：canvas=${nativeCanvas.el.width}x${nativeCanvas.el.height}` +
                    ` 已解码=${decodedFrameCount} health=${captureHealthState || '-'}`)
                // 启动健康门控：主进程取前 10 帧判黑，收到结论才建流；
                // 通知超时（4 秒）按可用处理，中途变黑由运行期回退处理。
                await waitCaptureHealth(4000)
                const canvas = nativeCanvas.el
                if (typeof canvas.captureStream !== 'function') {
                    throw new Error('当前环境不支持 captureStream')
                }
                const stream = canvas.captureStream(30)
                const tracks = stream.getVideoTracks()
                AppLog.info('RTC', `${VIDEO_DEBUG_TAG} canvas.captureStream(30) 返回：轨道数=${tracks.length}` +
                    ` ${tracks.map(trackDebug).join(' | ')} 健康=${captureHealthState || '-'}`)
                if (tracks.length > 0) return stream
                throw new Error('原生采集流没有视频轨')
            } catch (err) {
                AppLog.error('RTC', `${VIDEO_DEBUG_TAG} 无光标采集不可用（${err.message}），改走系统采集`)
                stopNativeCapture()
            }
        }
    } else {
        AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 原生采集接口不全，直接使用系统采集`)
    }
    AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 进入系统采集兜底路径`)
    return systemDisplayStream()
}

// 发起方持有的 PeerConnection 以及控制、移动两条 DataChannel
let pc, dc, dcMove
// 应答方持有的 PeerConnection 以及控制、移动两条 DataChannel
let pc_, dc_, dcMove_

// 会话代次：每次新建 PeerConnection 递增，仅当代次一致时才执行清理。
// watchPeerState 与关闭回调捕获建连时的代次，异步到达的终态事件
// 因此不会作用于后来新建的会话。
let sessionSeq = 0

// 键鼠事件按类型分流：move/wheel 走无序不重传移动通道（过期即丢，不阻塞队头），
// 点击/按键/心跳走可靠有序控制通道。点击 down/up 自带坐标，注入前重新定位，
// 不依赖 move 是否送达；弹出菜单的 hover 更新由 83fps 连发保证，丢一条无碍。
// 控制通道积压时只丢弃（分流后控制通道内已无 move/wheel），按键与心跳始终送达。
const CH_CTRL = 'mwfh-ctrl'
const CH_MOVE = 'mwfh-move'

/**
 * DataChannel 的 error 事件在 Chromium 中常为无 message 的 Event，
 * 直接拼接 err.message 会得到 undefined；按关联错误、事件类型逐层取值。
 * @param {*} err error 事件对象或错误文本
 */
function channelErrorText(err) {
    if (err === null || err === undefined) return '未知原因'
    if (typeof err === 'string') return err
    if (err.error && err.error.message) return String(err.error.message)
    if (err.message) return String(err.message)
    if (err.type) return '通道事件 ' + String(err.type)
    return '未知原因'
}

/**
 * 只保留浏览器允许写入的编码字段。getParameters() 会带回 ssrc/rid/
 * transactionId 等只读字段，原样回传会触发 Read-only field modified，
 * 使码率与降级策略都写不进 sender。初始配置与自适应降档共用一个白名单。
 * @param {RTCRtpSendParameters} params 浏览器返回的当前参数
 * @param {number} [bitrate] 下发的最大码率，不传则沿用原值
 * @param {string} [degradation] 下发的降级策略，不传则不携带该字段
 */
function writableVideoParams(params, bitrate, degradation) {
    const src = params && typeof params === 'object' ? params : {}
    const out = {}
    if (degradation) out.degradationPreference = degradation
    const list = Array.isArray(src.encodings) && src.encodings.length ? src.encodings : [{}]
    out.encodings = list.map(enc => {
        const item = {}
        if (!enc || typeof enc !== 'object') return item
        // 保留已在生效的播放约束，避免下发码率时把分辨率/帧率限制抹掉
        for (const key of ['active', 'scaleResolutionDownBy', 'maxFramerate', 'priority', 'networkPriority']) {
            if (enc[key] !== undefined) item[key] = enc[key]
        }
        if (bitrate !== undefined) {
            item.maxBitrate = bitrate
            item.minBitrate = 0
        } else {
            if (enc.maxBitrate !== undefined) item.maxBitrate = enc.maxBitrate
            if (enc.minBitrate !== undefined) item.minBitrate = enc.minBitrate
        }
        return item
    })
    return out
}

// ========== 视频低延迟与码率自适应 ==========
// 控制消息走 SCTP 小包，视频走 RTP 大帧：编码产出速率超出可用带宽时，
// 帧堆积在发送队列，造成画面滞后。桌面内容（文字/线条）压缩率高，
// 4K 屏以 20Mbps 为上限即可清晰，编码器按该上限产出
// 可限制队列持续积压。
const VIDEO_BITRATE_MAX = 20000000
const VIDEO_BITRATE_MIN = 1500000
const VIDEO_ADAPT_INTERVAL = 2000
// 画面静止时编码输出很少，此区间不据此判定带宽不足
const VIDEO_IDLE_KBPS = 500
// 降档后留出收敛时间，避免码率在带宽临界点反复升降
const VIDEO_ADAPT_COOLDOWN_MS = 8000
// 远程入射报告的有效丢包率超过此值即视为链路拥塞
const VIDEO_HIGH_LOSS = 0.05
let bitrateTimer = null

// ========== 心跳保活与掉线检测 ==========
// 数据通道每 1 秒互发心跳，控制通道与移动通道同时发送；
// 被控窗口最小化后 Chromium 仍可能出现秒级定时器抖动，
// 10 秒未收到心跳才判定掉线，避免点击 Shell 或窗口隐藏时误断。
const HB_INTERVAL = 1000
const HB_TIMEOUT = 10000
const HB_CHECK_INTERVAL = 500
const HB_HANDSHAKE_TIMEOUT = 15000  // 建连初期预留 15 秒握手窗口
const ICE_DISCONNECT_GRACE_MS = 15000 // ICE 瞬时断开的复查宽限

let hbSendTimer = null
let hbCheckTimer = null
let hbLastAt = 0       // 0 表示尚未收到对方心跳，此阶段不做超时判定
let hbStartedAt = 0
let hbRole = null      // 取值 'watch' 为主控端，'controlled' 为被控端
let hbClosing = false  // 同一轮断开只触发一次，心跳与 ICE 状态不重复清理

// ========== 会话剪贴板互通 ==========
// 会话期间双向同步文本剪贴板：任一端复制 → 对端粘贴直接可用。
// 两端对称轮询本地剪贴板，变化即经控制通道发送 {t:'clip'}；
// 对端写入后记住内容，避免同一份文本在两端之间无限回环。
const CLIP_POLL_INTERVAL = 1500
// 单次同步的文本上限：剪贴板塞超大内容（如整文件文本）时截断保护通道
const CLIP_MAX_CHARS = 1024 * 1024
let clipPollTimer = null
let lastClipSent = null   // 本端最近一次发给对端的内容，防止自产自销
let lastClipRecv = null   // 本端最近一次收到并写入的内容，防止对端回环

/** 会话期间轮询本地剪贴板，检测到新内容即发给对端 */
function clipSyncPoll() {
    const ea = window.ea
    if (!ea || typeof ea.getClipboardText !== 'function') return
    ea.getClipboardText().then((text) => {
        if (typeof text !== 'string' || text.length === 0) return
        if (text.length > CLIP_MAX_CHARS) return
        // 与刚收到写入的内容相同（对端发来的回声）或刚发过的内容则跳过
        if (text === lastClipRecv || text === lastClipSent) return
        lastClipSent = text
        const ch = hbRole === 'controlled' ? dc_ : dc
        sendMessage(ch, {t: 'clip', text, ts: Date.now()})
    }).catch(() => { /* 单轮读取失败跳过，下一轮继续 */ })
}

/** 启动剪贴板轮询（仅在心跳启动即会话建立时调用） */
function clipSyncStart() {
    clipSyncStop()
    lastClipSent = null
    lastClipRecv = null
    clipPollTimer = setInterval(clipSyncPoll, CLIP_POLL_INTERVAL)
}

/** 停止剪贴板轮询 */
function clipSyncStop() {
    if (clipPollTimer) {
        clearInterval(clipPollTimer)
        clipPollTimer = null
    }
}

/**
 * 消费对端发来的剪贴板内容，返回 true 表示已被处理。
 * 收到即记录内容并写入本地剪贴板，本端轮询据此跳过，不产生回环。
 */
function clipConsume(raw) {
    let msg
    try {
        msg = typeof raw === 'string' ? JSON.parse(raw) : raw
    } catch (e) {
        return false
    }
    if (!msg || msg.t !== 'clip' || typeof msg.text !== 'string' || msg.text.length === 0) return false
    lastClipRecv = msg.text
    const ea = window.ea
    if (ea && typeof ea.setClipboardText === 'function') {
        ea.setClipboardText(msg.text).catch(() => { /* 写入失败由用户手动重试 */ })
    }
    return true
}

/**
 * 通道在 ondatachannel 回调返回时可能已处于 open，此时 onopen 不会再触发。
 * 统一处理两种时序：已 open 立即启动保活，否则挂 onopen 等待其 open。
 */
function startHeartbeatWhenOpen(channel, role) {
    if (!channel) return
    const start = () => {
        heartbeatStart(role)
    }
    if (channel.readyState === 'open') start()
    else channel.onopen = start
}

/** 消费保活消息，返回 true 表示已被处理、不向上层键鼠注入传递 */
function heartbeatConsume(raw) {
    let msg
    try {
        msg = typeof raw === 'string' ? JSON.parse(raw) : raw
    } catch (e) {
        return false
    }
    if (!msg || (msg.t !== 'hb' && msg.t !== 'bye')) return false

    if (msg.t === 'bye') {
        heartbeatTriggerDisconnect()
    } else {
        hbLastAt = Date.now()
    }
    return true
}

/** 保活检测：超过超时阈值未收到对端心跳即断开 */
function heartbeatCheck() {
    if (!hbRole || hbClosing) return
    const now = Date.now()
    // 尚未收到对方心跳时按握手窗口等待，不对新建连接判超时
    if (hbLastAt === 0) {
        if (now - hbStartedAt > HB_HANDSHAKE_TIMEOUT) {
            AppLog.warn('RTC', '连接超时，对方可能不在线')
            heartbeatTriggerDisconnect()
        }
        return
    }
    if (now - hbLastAt > HB_TIMEOUT) {
        AppLog.warn('RTC', '连接已中断，对方可能已退出')
        heartbeatTriggerDisconnect()
    }
}

/** 心跳或对方通知触发的断开：停止保活并回调页面清理流程 */
function heartbeatTriggerDisconnect() {
    if (hbClosing) return
    hbClosing = true
    const role = hbRole
    heartbeatStop()
    if (role === 'watch' && typeof disconnectWatch === 'function') disconnectWatch()
    else if (role === 'controlled' && typeof disconnectControlled === 'function') disconnectControlled()
}

/** 通道出错：写可读原因后走统一断连，与 onclose、心跳超时不重复清理 */
function reportChannelError(err) {
    if (hbClosing) return
    AppLog.error('RTC', '连接通道异常：' + channelErrorText(err))
    heartbeatTriggerDisconnect()
}

/** 按角色启动心跳发送与超时检测：watch 主控端 / controlled 被控端 */
function heartbeatStart(role) {
    heartbeatStop()
    hbRole = role
    hbLastAt = 0
    hbStartedAt = Date.now()
    hbClosing = false
    hbSendTimer = setInterval(() => {
        const ch = role === 'watch' ? dc : dc_
        if (!ch || ch.readyState !== 'open') {
            heartbeatTriggerDisconnect()
            return
        }
        const msg = {t: 'hb', ts: Date.now()}
        const extra = role === 'watch' ? dcMove : dcMove_
        sendMessage(ch, msg)
        if (extra && extra.readyState === 'open') sendMessage(extra, msg)
    }, HB_INTERVAL)
    hbCheckTimer = setInterval(heartbeatCheck, HB_CHECK_INTERVAL)
    // 会话建立即开始剪贴板互通，断开时随心跳一并停止
    clipSyncStart()
}

/** 清除心跳发送与检测定时器，并清空角色标记 */
function heartbeatStop() {
    if (hbSendTimer) clearInterval(hbSendTimer)
    if (hbCheckTimer) clearInterval(hbCheckTimer)
    hbSendTimer = null
    hbCheckTimer = null
    clipSyncStop()
    hbRole = null
}

/** 主动断开前通知对端，使两端同步退出，无需等待 ICE 状态变迁 */
function heartbeatNotifyPeer() {
    for (const ch of [dc, dc_]) {
        if (ch && ch.readyState === 'open') sendMessage(ch, {t: 'bye'})
    }
    heartbeatStop()
}

/**
 * 判断 ICE 候选是否可用于通信，供候选收集阶段过滤。
 * macOS 上 Docker/VMware 会创建 bridge100 等虚拟网卡，其私网地址
 * （192.168.252.x）与 ULA IPv6（fda2:…）不可达；这类候选若送给对端，
 * ICE 可能选中虚拟网卡链路，视频通而数据通道半通。
 * 因此 loopback、link-local、ULA 一律返回 false，
 * 只保留物理网卡地址与公网地址参与链路选择。
 * @param {RTCIceCandidate} cand
 */
function isUsableCandidate(cand) {
    if (!cand) return false
    const line = (typeof cand.candidate === 'string' ? cand.candidate : '') || ''
    // 候选行格式：candidate:<foundation> <comp> <proto> <prio> <addr> <port> typ <type>
    // 优先读取 candidate.address 字段，再退回解析 candidate 字符串中的地址。
    const addr = (typeof cand.address === 'string' && cand.address) ? cand.address
        : (line.split(/\s+/)[4] || '')
    if (!addr) return true
    const ip = addr.replace(/^\[|\]$/g, '')
    // 回环地址：127.0.0.0/8 与 ::1
    if (/^127\./.test(ip) || ip === '::1') return false
    // 链路本地地址：169.254.0.0/16 与 fe80::/10
    if (/^169\.254\./.test(ip) || /^fe[89ab]/i.test(ip)) return false
    // 唯一本地地址 ULA：fc00::/7（fda2:… 属于此类），公网不可路由
    if (/^f[cd]/i.test(ip)) return false
    return true
}

/**
 * 等待 ICE 候选收集完成并就地过滤不可达候选。
 * 收到候选后静默 200ms 即结束，最长 1200ms 兜底，无需等待 null 信号；
 * 每项候选经 isUsableCandidate 判定后才进入返回列表，丢弃数写入日志。
 * @param {RTCPeerConnection} peer
 * @returns {Promise<{sdp: RTCSessionDescription, candidates: RTCIceCandidate[]}>}
 */
function waitAllIceComplete(peer) {
    return new Promise((resolve) => {
        const allCandidates = []
        let dropped = 0
        let finished = false
        let quietTimer = null

        const finish = () => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            if (quietTimer) clearTimeout(quietTimer)
            peer.onicecandidate = null
            if (dropped) AppLog.info('RTC', `已过滤虚拟网卡 ${dropped} 个，保留可用地址 ${allCandidates.length} 个`)
            resolve({sdp: peer.localDescription, candidates: allCandidates})
        }

        // 最长等待，无响应时也能按已收集候选继续
        const timer = setTimeout(() => finish(), 1200)

        peer.onicecandidate = (e) => {
            if (e.candidate) {
                if (!isUsableCandidate(e.candidate)) {
                    dropped++
                    return
                }
                allCandidates.push(e.candidate)
                // 候选静默视作收集完毕，缩短建连等待时间
                if (quietTimer) clearTimeout(quietTimer)
                quietTimer = setTimeout(() => finish(), 200)
            } else {
                // 收到 null 候选，收集结束
                finish()
            }
        }
    })
}

// ========== 发起方：主控端，观看对方屏幕 ==========

/**
 * 生成两端共用的 RTC 配置。
 * 节点通过局域网 HTTP 发现、公网走 getPublicIPv6 直连，
 * host 候选即可满足建连，无需公网 STUN 服务。
 * iceServers 为空、iceCandidatePoolSize 为 0，建连前不触发外网探测。
 * iceTransportPolicy='all' 允许全部候选类型；
 * bundlePolicy='max-bundle' 让媒体与数据复用单一传输通道。
 */
function rtcConfig() {
    return {
        iceServers: [],
        iceTransportPolicy: 'all',
        iceCandidatePoolSize: 0,
        bundlePolicy: 'max-bundle'
    }
}

/**
 * 订阅连接状态并触发统一清理，failed/closed 立即回调 onDisconnect。
 * disconnected 延迟 5 秒复查，恢复 connected 则取消，避免抖动误判；
 * 真正的掉线由应用层心跳负责。
 */
function watchPeerState(peer, onDisconnect) {
    const mySession = sessionSeq
    let notified = false
    let disconnectTimer = null

    const fire = () => {
        if (notified) return
        notified = true
        // 已断开会话的迟到事件不影响当前会话
        if (mySession !== sessionSeq) return
        if (hbRole) heartbeatStop()
        onDisconnect()
    }
    const check = (state) => {
        if (notified) return
        if (state === 'failed' || state === 'closed') {
            fire()
        } else if (state === 'disconnected') {
            if (disconnectTimer) return
            disconnectTimer = setTimeout(() => {
                disconnectTimer = null
                if (peer.iceConnectionState === 'disconnected' ||
                    peer.connectionState === 'disconnected') fire()
            }, ICE_DISCONNECT_GRACE_MS)
        } else if (state === 'connected' && disconnectTimer) {
            clearTimeout(disconnectTimer)
            disconnectTimer = null
        }
    }
    peer.oniceconnectionstatechange = () => check(peer.iceConnectionState)
    peer.onconnectionstatechange = () => check(peer.connectionState)
}

/**
 * 发起方创建 PeerConnection、两条数据通道与只收视频的收发器，生成 offer 并经信令送出。
 * @param {object} node - 对方节点信息
 * @param {HTMLVideoElement} videoDom - 视频播放元素
 */
async function startRtc(node, videoDom) {
    sessionSeq++
    hbClosing = false
    pc = new RTCPeerConnection(rtcConfig())
    watchPeerState(pc, () => disconnectWatch())

    // 控制通道：可靠有序，点击/按键/心跳/释放不允许丢失。
    // 移动通道：无序 + maxRetransmits=0，move/wheel 过期即丢，
    // 弱网下移动洪流不会堵住控制通道的 SCTP 队头。
    // 两条通道彼此独立，点击送达不受移动流量与丢包影响。
    dc = pc.createDataChannel(CH_CTRL, {ordered: true})
    dcMove = pc.createDataChannel(CH_MOVE, {ordered: false, maxRetransmits: 0})
    startHeartbeatWhenOpen(dc, 'watch')
    dc.onmessage = (ev) => {
        // 对端剪贴板变化先消费，其余心跳消息按保活逻辑处理
        if (clipConsume(ev.data)) return
        heartbeatConsume(ev.data)
    }
    // 通道关闭/出错立即触发断开，不等待心跳轮询；窗口最小化时轮询会被节流，
    // 这条事件路径让对方断开能即时被感知。
    dc.onclose = () => heartbeatTriggerDisconnect()
    dc.onerror = reportChannelError

    // 声明只收视频的收发器，发起方不向对端发送本地画面
    pc.addTransceiver('video', {direction: 'recvonly'})

    // 接收远端视频轨道并绑定到 videoDom
    const remoteStream = new MediaStream()
    pc.ontrack = (e) => {
        if (e.track.kind === 'video') {
            // 实时远程控制：抖动时宁可丢帧也不要缓冲积压。
            // playoutDelayHint 作用于轨道的播放时延，jitterBufferTarget 作用于
            // Chromium 接收侧抖动缓冲区，两者同时为 0 才能让画面始终跟随最新帧。
            try {
                if ('playoutDelayHint' in e.track) e.track.playoutDelayHint = 0
            } catch (err) {
                // 浏览器不支持该接口时按默认播放策略继续
            }
            try {
                if (e.receiver && 'jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0
            } catch (err) {
                // 浏览器不支持该接口时按默认缓冲策略继续
            }
        }
        remoteStream.addTrack(e.track)
        playRemoteVideo()
    }

    /**
     * 绑定远端流并播放。多条轨道到达会多次触发：srcObject 只在变化时赋值，
     * 避免同引用重复触发 load；play() 被新 load request 打断（AbortError）
     * 属于流切换竞态，新流会照常播放，不报故障。
     */
    const playRemoteVideo = () => {
        if (videoDom.srcObject !== remoteStream) videoDom.srcObject = remoteStream
        const p = videoDom.play()
        if (p) p.catch(err => {
            if (err && err.name === 'AbortError') return
            AppLog.error('RTC', '画面播放失败：' + err.message)
        })
    }

    // 生成 offer，设置本地描述并等待 ICE 候选收集
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    const signalData = await waitAllIceComplete(pc)
    // 经 HTTP 信令把 offer 与候选送给对方
    window.ea.viewOtherNode(node, JSON.stringify(signalData))
}

/**
 * 发起方接收对方的 answer，完成建连后的界面与坐标同步。
 * @param {object} screen - 对方屏幕尺寸 {width, height}
 * @param {object} param1 - {sdp, candidates}
 */
async function handleRemoteAnswer(screen, {sdp, candidates}) {
    await pc.setRemoteDescription(new RTCSessionDescription(sdp))
    // 将对方 ICE 候选加入当前连接
    for (const cand of candidates) {
        await pc.addIceCandidate(new RTCIceCandidate(cand))
    }
    // 建连完成后最大化观看窗口
    window.ea.maximize()
    // 记录远端屏幕尺寸供展示与映射使用
    setRemoteScreen(screen)
    // 会话留痕：画面真正可用即计会话起点
    watchStartedAt = Date.now()
    // 启动连接质量采样，结果渲染到观看控制条
    startWatchStats()
    // 按远端屏幕尺寸更新键鼠坐标映射基准
    if (typeof updateRemoteDisplay === 'function') {
        updateRemoteDisplay(screen.width, screen.height)
    }
}

// ========== 应答方：被控端，被对方观看 ==========

/**
 * 设置被控端屏幕轨道的编码质量，在清晰度与低延迟之间取平衡。
 * - contentHint='detail'：编码器优先保住文字/线条细节，不按运动视频压缩
 * - maxBitrate 20Mbps：编码产出上限而非固定值；
 *   4K 桌面内容在该上限下足够清晰，且能限制发送队列积压
 * - minBitrate 0：不设下限，码率可随可用带宽下调
 * - degradationPreference='balanced'：弱网下同时降低分辨率与帧率，
 *   每帧体积与编码耗时随分辨率下降，队列不易堆积
 *
 * setParameters 在 degradationPreference 非 disabled 时会拒绝同时携带
 * scaleResolutionDownBy / maxFramerate（InvalidModificationError），
 * 采集端已按 frameRate:30 约束，这里只下发码率与降级策略。
 * 下发前按白名单剔除只读字段，避免 Chromium 拒绝整组参数；仍被拒时降级为仅下发码率。
 * @param {MediaStreamTrack} track
 * @param {RTCRtpSender} sender
 */
function applyVideoQuality(track, sender) {
    try {
        if (track && 'contentHint' in track) track.contentHint = 'detail'
    } catch (e) {
        // 浏览器不支持内容提示时按默认编码继续
    }
    try {
        if (!sender || typeof sender.getParameters !== 'function' ||
            typeof sender.setParameters !== 'function') return
        const apply = (params) => {
            try { return Promise.resolve(sender.setParameters(params)) }
            catch (e) { return Promise.reject(e) }
        }
        // 白名单重建参数，剔除 getParameters 带回的 ssrc/rid/transactionId 等只读字段
        const full = writableVideoParams(sender.getParameters(), VIDEO_BITRATE_MAX, 'balanced')
        apply(full).then(() => {
            // 编码参数写入成功，无需向使用者播报内部细节
        }, (err) => {
            AppLog.info('RTC', '画面编码策略已调整，改为仅设置码率：' + channelErrorText(err))
            try {
                return apply(writableVideoParams(sender.getParameters(), VIDEO_BITRATE_MAX))
            } catch (e) {
                return Promise.reject(e)
            }
        }).catch(err => {
            AppLog.warn('RTC', '视频编码参数未生效：' + channelErrorText(err))
        })
    } catch (e) {
        // 编码接口不可用时按浏览器默认参数继续
    }
}

/** 把新码率上限写入 sender 编码参数，与初始配置共用白名单，失败由下一轮重试 */
function setSenderMaxBitrate(sender, bps) {
    if (!sender || typeof sender.getParameters !== 'function' ||
        typeof sender.setParameters !== 'function') return
    try {
        const params = writableVideoParams(sender.getParameters(), bps)
        Promise.resolve(sender.setParameters(params)).catch(() => {
            // 单次下发失败由下一轮自适应重试，不打扰使用者
        })
    } catch (e) {
        // 统计接口暂不可用时跳过本轮
    }
}

/**
 * 按实测发送速率与 RTT 周期性收敛视频码率上限，
 * 防止发送队列积压抬高端到端延迟。
 *
 * 每 VIDEO_ADAPT_INTERVAL 读取一次 getStats：outbound-rtp 的 bytesSent 估算发送速率、
 * qualityLimitationReason 反映编码器受限原因，remote-inbound-rtp 的 fractionLost 给出丢包率，
 * 成功 candidate-pair 提供 RTT 与带宽估计 availableOutgoingBitrate。
 * 编码器明确报带宽受限时单轮降档，其余信号累计两轮降档；带宽富余且无丢包时经
 * setSenderMaxBitrate 升回，降档后 8 秒冷却期避免临界点震荡。
 * 控制消息走独立的 SCTP 通道，码率调整只作用于视频链路，不干预键鼠事件。
 *
 * @param {RTCRtpSender} sender 视频发送器
 * @param {RTCPeerConnection} peer 用于读取 getStats
 */
function startBitrateAdaptation(sender, peer) {
    stopBitrateAdaptation()
    if (!sender || !peer || typeof peer.getStats !== 'function') return
    let lastBytes = 0
    let lastAt = 0
    let lowRounds = 0
    let highRounds = 0
    let currentMax = VIDEO_BITRATE_MAX
    let busy = false
    let cooldownUntil = 0

    bitrateTimer = setInterval(async () => {
        if (busy) return
        busy = true
        try {
            const stats = await peer.getStats()
            let bytesSent = 0
            let rtt = 0
            let limitReason = ''
            let fractionLost = 0
            let availableKbps = 0
            if (stats && typeof stats.forEach === 'function') {
                stats.forEach(r => {
                    if (r.type === 'outbound-rtp' &&
                        (r.kind === 'video' || r.mediaType === 'video') && !r.isRemote) {
                        bytesSent = r.bytesSent || 0
                        limitReason = r.qualityLimitationReason || ''
                    }
                    if (r.type === 'remote-inbound-rtp' &&
                        (r.kind === 'video' || r.mediaType === 'video')) {
                        fractionLost = r.fractionLost || 0
                    }
                    if (r.type === 'candidate-pair' &&
                        (r.selected || r.nominated) && r.state === 'succeeded') {
                        rtt = r.currentRoundTripTime || 0
                        availableKbps = (r.availableOutgoingBitrate || 0) / 1000
                    }
                })
            }
            const now = Date.now()
            if (lastAt && bytesSent >= lastBytes) {
                const seconds = (now - lastAt) / 1000
                const kbps = seconds > 0 ? (bytesSent - lastBytes) * 8 / seconds / 1000 : 0
                // 画面静止时编码输出本来就少，不能据此误判带宽不足
                if (kbps >= VIDEO_IDLE_KBPS) {
                    // qualityLimitationReason='bandwidth' 是编码器直接给出的拥塞信号，
                    // 单轮命中即降档；发送速率、RTT 与丢包率作为补充信号累计两轮。
                    const bandwidthLimited = limitReason === 'bandwidth'
                    const pressure = kbps < currentMax / 1000 * 0.7 || rtt > 0.2 ||
                        fractionLost > VIDEO_HIGH_LOSS
                    if (pressure) {
                        lowRounds += bandwidthLimited ? 2 : 1
                        highRounds = 0
                    } else if (kbps > currentMax / 1000 * 0.95 && rtt < 0.1 &&
                        fractionLost < VIDEO_HIGH_LOSS / 2 &&
                        (!availableKbps || kbps < availableKbps * 0.9)) {
                        highRounds++
                        lowRounds = 0
                    } else {
                        lowRounds = 0
                        highRounds = 0
                    }
                    if (lowRounds >= 2) {
                        currentMax = Math.max(VIDEO_BITRATE_MIN, Math.round(currentMax * 0.7))
                        setSenderMaxBitrate(sender, currentMax)
                        lowRounds = 0
                        cooldownUntil = now + VIDEO_ADAPT_COOLDOWN_MS
                        AppLog.warn('RTC', `网络较慢，画质码率降至 ${(currentMax / 1000000).toFixed(1)}Mbps`)
                    } else if (highRounds >= 4 && now >= cooldownUntil) {
                        currentMax = Math.min(VIDEO_BITRATE_MAX, Math.round(currentMax * 1.2))
                        setSenderMaxBitrate(sender, currentMax)
                        highRounds = 0
                        AppLog.info('RTC', `网络好转，画质码率升至 ${(currentMax / 1000000).toFixed(1)}Mbps`)
                    }
                }
            }
            lastBytes = bytesSent
            lastAt = now
        } catch (e) {
            // 统计接口偶发不可用，下一轮按已有基准继续计算
        } finally {
            busy = false
        }
    }, VIDEO_ADAPT_INTERVAL)
}

/** 停止码率自适应定时器，断开连接时调用以释放定时资源 */
function stopBitrateAdaptation() {
    if (bitrateTimer) {
        clearInterval(bitrateTimer)
        bitrateTimer = null
    }
}

// ========== 主控端连接质量实时展示 ==========
// 观看端每 2 秒读一次 getStats：RTT、丢包率、码率、帧率全部来自接收侧统计，
// 结果经页面钩子 updateWatchStats 渲染到观看控制条，排查卡顿不用翻日志。
const WATCH_STATS_INTERVAL = 2000
let watchStatsTimer = null
// 上一次采样基线，用于差分计算：码率/丢包/帧率都取区间增量
let lastWatchStats = null

/** 采集一轮接收侧统计并差分出可读指标 */
async function collectWatchStats() {
    if (!pc || typeof pc.getStats !== 'function') return
    try {
        const stats = await pc.getStats()
        let bytesRecv = 0
        let packetsRecv = 0
        let packetsLost = 0
        let framesDecoded = 0
        let rtt = 0
        stats.forEach(r => {
            if (r.type === 'inbound-rtp' &&
                (r.kind === 'video' || r.mediaType === 'video') && !r.isRemote) {
                bytesRecv = r.bytesReceived || 0
                packetsRecv = r.packetsReceived || 0
                packetsLost = r.packetsLost || 0
                framesDecoded = r.framesDecoded || 0
            }
            if (r.type === 'candidate-pair' &&
                (r.selected || r.nominated) && r.state === 'succeeded') {
                rtt = r.currentRoundTripTime || 0
            }
        })
        const now = Date.now()
        let kbps = 0
        let lossPct = 0
        let fps = 0
        if (lastWatchStats && now > lastWatchStats.at) {
            const seconds = (now - lastWatchStats.at) / 1000
            if (bytesRecv >= lastWatchStats.bytes) {
                kbps = (bytesRecv - lastWatchStats.bytes) * 8 / seconds / 1000
            }
            const pktDelta = packetsRecv - lastWatchStats.packetsRecv
            const lostDelta = Math.max(0, packetsLost - lastWatchStats.packetsLost)
            if (pktDelta + lostDelta > 0) {
                lossPct = lostDelta / (pktDelta + lostDelta) * 100
            }
            if (framesDecoded >= lastWatchStats.frames) {
                fps = (framesDecoded - lastWatchStats.frames) / seconds
            }
        }
        lastWatchStats = {bytes: bytesRecv, packetsRecv, packetsLost, frames: framesDecoded, at: now}
        if (typeof updateWatchStats === 'function') {
            updateWatchStats({rtt: Math.round(rtt * 1000), loss: lossPct, kbps, fps})
        }
    } catch (e) {
        // 统计接口偶发不可用，下一轮继续
    }
}

/** 观看会话建立后启动质量采样 */
function startWatchStats() {
    stopWatchStats()
    lastWatchStats = null
    watchStatsTimer = setInterval(collectWatchStats, WATCH_STATS_INTERVAL)
}

/** 停止质量采样并清空展示 */
function stopWatchStats() {
    if (watchStatsTimer) {
        clearInterval(watchStatsTimer)
        watchStatsTimer = null
    }
    lastWatchStats = null
    if (typeof updateWatchStats === 'function') updateWatchStats(null)
}

// ========== 会话留痕 ==========
// 两端会话起点：主控端在 answer 落地（真正看到画面）时计，被控端在收到
// offer 进入被控模式时计。断开时页面据此生成操作摘要写入追踪面板。
let watchStartedAt = 0
let controlledStartedAt = 0

/** 读取会话起点供页面生成留痕摘要；role 取 'watch' 或 'controlled' */
function rtcSessionInfo(role) {
    return {startedAt: role === 'controlled' ? controlledStartedAt : watchStartedAt}
}

/**
 * 应答方处理收到的 offer，采集屏幕并回送 answer。
 * @param {string} name - 对方节点名称
 * @param {string} addr - 对方地址
 * @param {string} secret - 对方密钥
 * @param {object} param3 - {sdp, candidates}
 */
async function handleRemoteOffer(name, addr, secret, {sdp, candidates}) {
    // 收到请求即预热注入器并进入被控模式，与选屏和 ICE 收集并行
    if (window.ea && typeof window.ea.prepareInput === 'function') window.ea.prepareInput()
    enterControlledMode(name)
    // 新会话重置采集回退状态，上一轮系统采集轨道不留到本轮
    if (systemFallbackStream) systemFallbackStream.getTracks().forEach(t => t.stop())
    systemFallbackStream = null
    systemFallbackActive = false
    runtimeFallbackHandler = null
    videoSender = null
    // 会话留痕：被控会话起点
    controlledStartedAt = Date.now()

    sessionSeq++
    hbClosing = false
    pc_ = new RTCPeerConnection(rtcConfig())
    watchPeerState(pc_, () => disconnectControlled())

    // 监听对方创建的两条数据通道并按 label 分流
    pc_.ondatachannel = (e) => {
        const ch = e.channel
        if (ch.label === CH_MOVE) {
            dcMove_ = ch
            ch.onmessage = (ev) => {
                if (heartbeatConsume(ev.data)) return
                window.ea.monitorInput(ev.data)
            }
            return
        }
        dc_ = ch
        startHeartbeatWhenOpen(dc_, 'controlled')
        ch.onmessage = (ev) => {
            // 对端剪贴板内容与保活消息在此消费，其余交给注入器
            if (clipConsume(ev.data)) return
            if (heartbeatConsume(ev.data)) return
            window.ea.monitorInput(ev.data)
        }
        // 对方断开时通道先关闭，立即走统一清理，摆脱被节流的心跳轮询。
        ch.onclose = () => heartbeatTriggerDisconnect()
        ch.onerror = reportChannelError
    }

    // 1. 应用远端 offer 与候选
    await pc_.setRemoteDescription(new RTCSessionDescription(sdp))
    for (const cand of candidates) {
        await pc_.addIceCandidate(new RTCIceCandidate(cand))
    }

    // 2. 采集屏幕流并把轨道加入连接
    let localStream
    try {
        // 三端统一走无光标采集，失败回退 getDisplayMedia
        localStream = await captureScreenStream()
        const localTracks = localStream.getTracks()
        AppLog.info('RTC', `${VIDEO_DEBUG_TAG} captureScreenStream 返回：轨道数=${localTracks.length}` +
            ` ${localTracks.map(trackDebug).join(' | ')}`)
        for (const track of localTracks) {
            const sender = pc_.addTrack(track, localStream)
            if (track.kind === 'video') {
                applyVideoQuality(track, sender)
                startBitrateAdaptation(sender, pc_)
                videoSender = sender
                AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 视频轨道已加入 PeerConnection：${trackDebug(track)}` +
                    ` sender有轨道=${!!sender.track} 回退激活=${systemFallbackActive ? 1 : 0}`)
                // 运行期黑帧回退：只换发送轨道，SDP 不重协商，画面先保住可见。
                const fallbackSession = sessionSeq
                runtimeFallbackHandler = async (reason) => {
                    AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 运行期换轨开始：${reason}`)
                    const stream = await systemDisplayStream()
                    if (fallbackSession !== sessionSeq) {
                        AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 运行期换轨取消：会话已从 ${fallbackSession} 变为 ${sessionSeq}`)
                        stream.getTracks().forEach(t => t.stop())
                        return
                    }
                    const next = stream.getVideoTracks()[0]
                    if (!next) throw new Error('系统采集没有视频轨')
                    const previous = videoSender && videoSender.track
                    if (videoSender && typeof videoSender.replaceTrack === 'function') {
                        await videoSender.replaceTrack(next)
                    }
                    systemFallbackStream = stream
                    if (previous && previous !== next) previous.stop()
                    applyVideoQuality(next, videoSender)
                    AppLog.warn('RTC', `${VIDEO_DEBUG_TAG} 运行期换轨完成：旧=${trackDebug(previous)} 新=${trackDebug(next)}`)
                }
            }
        }
    } catch (err) {
        AppLog.error('RTC', `${VIDEO_DEBUG_TAG} 屏幕采集失败：${err.message}`)
        // enterControlledMode 已显示被控遮罩、prepareInput 已预热注入器，
        // 采集失败时统一走 disconnectControlled 清理，界面不会停在"正在被控制"。
        if (typeof disconnectControlled === 'function') disconnectControlled()
        return
    }

    // 3. 生成 answer 并等待候选收集
    const answer = await pc_.createAnswer()
    await pc_.setLocalDescription(answer)
    const signalData = await waitAllIceComplete(pc_)

    // 经 HTTP 信令把 answer 与候选回送对方
    window.ea.callbackViewNode({name, addr, secret}, JSON.stringify(signalData))

    // 选屏结束后最小化窗口，让出屏幕
    window.ea.minimize()
}

/** 发起方关闭观看连接并恢复窗口 */
function rtcPcClose() {
    heartbeatNotifyPeer()
    const closingSession = sessionSeq
    peerClose(pc, 'watch').then(() => {
        if (closingSession !== sessionSeq) return
        window.ea.unmaximize()
    }).catch(err => {
        // peerClose 内部已逐项 try/catch，这里兜底异步异常，
        // 保证页面不会停在"正在断开"状态。
        AppLog.error('RTC', '断开观看时出错：' + err.message)
    })
}

/** 应答方关闭被控连接并恢复界面 */
async function rtcPc_Close() {
    heartbeatNotifyPeer()
    const closingSession = sessionSeq
    // 代次校验让迟到的 restore 只在仍属同一会话时调用，不触碰新会话的 player
    peerClose(pc_, 'controlled').finally(() => {
        if (closingSession !== sessionSeq) return
        window.ea.restore()
    })
}

/**
 * 分层异步关闭 PeerConnection，避免 DtlsTransport 报错。
 * 顺序：解绑事件回调 → 关数据通道 → 停媒体轨道 → 关连接 → 清本会话引用。
 * @param {RTCPeerConnection|null} peer
 * @param {'watch'|'controlled'} [side] - 主动断开时指定，仅关闭该侧通道与引用
 */
async function peerClose(peer, side) {
    if (!peer) return
    // 码率自适应只属于被控侧（发送屏幕的一方），
    // 关闭主控侧时保留被控会话的码率控制。
    if (!side || side === 'controlled') stopBitrateAdaptation()
    // 主控侧停止质量采样并清空控制条徽标
    if (!side || side === 'watch') stopWatchStats()
    // 被控侧停止无光标采集并回收帧资源，同时停掉系统采集回退轨道
    if (!side || side === 'controlled') {
        stopNativeCapture()
        runtimeFallbackHandler = null
        videoSender = null
        systemFallbackActive = false
        if (systemFallbackStream) {
            AppLog.info('RTC', `${VIDEO_DEBUG_TAG} 断开时停掉系统采集轨道：${systemFallbackStream.getTracks().map(trackDebug).join(' | ')}`)
            systemFallbackStream.getTracks().forEach(t => t.stop())
            systemFallbackStream = null
        }
    }
    // 被控侧断连立即释放所有按键：up 丢失时系统残留按下态，
    // 不主动释放鼠标会一直卡住，直到用户手动动一次物理鼠标才恢复。
    if (!side || side === 'controlled') {
        if (typeof window !== 'undefined' && window.ea && typeof window.ea.stopInput === 'function') {
            window.ea.stopInput()
        }
    }

    try {
        // 关闭前解绑事件回调：peer.close() 触发的 closed 终态是异步投递的，
        // watchPeerState 的监听若保留，其清理回调
        // 可能与后来新建的会话交错。
        for (const key of [
            'onicecandidate', 'ondatachannel', 'ontrack',
            'oniceconnectionstatechange', 'onconnectionstatechange',
            'onicegatheringstatechange', 'onnegotiationneeded'
        ]) {
            try { peer[key] = null } catch (e) { /* 只读属性跳过 */ }
        }

        // 标准 RTCPeerConnection 没有 dataChannels 属性（Electron/Chromium 同样没有），
        // 通道列表按 side 显式选取：主控侧取 dc/dcMove，被控侧取 dc_/dcMove_，
        // 未指定 side 时四条一并关闭，
        // 两侧会话互不干扰。
        const channels = side === 'watch' ? [dc, dcMove]
            : side === 'controlled' ? [dc_, dcMove_]
                : [dc, dcMove, dc_, dcMove_]
        for (const ch of channels) {
            try {
                if (ch && ch.readyState !== 'closed') ch.close()
            } catch (e) {
            }
        }

        // 停止本端发送轨道，包括屏幕共享轨道
        peer.getSenders().forEach(sender => {
            try {
                if (sender.track) sender.track.stop()
                sender.replaceTrack(null)
            } catch (e) {
            }
        })

        // 停止本端接收轨道
        peer.getReceivers().forEach(receiver => {
            try {
                if (receiver.track) receiver.track.stop()
            } catch (e) {
            }
        })

        // 轨道与通道处理完毕后关闭连接
        peer.close()
    } catch (err) {
        AppLog.error('RTC', `断开连接时出错：${err.message}`)
    } finally {
        // 清掉本会话引用，心跳发送、bye 通知与后续关闭均不触及这些通道。
        // 未指定 side 时按 peer 身份判断，覆盖测试与内部直接调用。
        if (side === 'watch' || (!side && peer === pc)) {
            pc = null
            dc = null
            dcMove = null
        }
        if (side === 'controlled' || (!side && peer === pc_)) {
            pc_ = null
            dc_ = null
            dcMove_ = null
        }
    }
}

// ========== 数据通道的消息发送封装 ==========

// 移动消息以约 83fps 的频率产生，发送路径上每一次 JSON.parse/stringify
// 都落在该热路径上。对象输入直接读字段分流，字符串输入才解析，字符串本身
// 原样透传由 sendMessage 发送，整条路径对对象输入只保留一次序列化。
/** 发起方发送消息：move/wheel 走不可靠通道，按键/点击/心跳走可靠有序控制通道 */
function rtcDcSendMessage(data) {
    // move/wheel 分流到无序不重传的移动通道：83fps 的移动洪流与点击共用
    // 一条有序可靠流时，弱网下 SCTP 队头阻塞会把点击的 up 拖后数秒（实测
    // 一次 down 与 up 注入相隔 9 秒），点击表现为卡死。move 丢失无害——
    // 83fps 下下一条 12ms 后即到，且 down/up 自带坐标在注入前重新定位，
    // 点击落点不依赖 move 是否送达。
    let evt = data
    if (typeof data === 'string') {
        try { evt = JSON.parse(data) } catch (e) { evt = null }
    }
    if (evt && DISPOSABLE_TYPES.has(evt.t) &&
        dcMove && dcMove.readyState === 'open') {
        sendMessage(dcMove, data)
        return
    }
    // 建连瞬间移动通道未 open 时 move 暂走可靠通道，只影响移动流畅度。
    sendMessage(dc, data)
}

// 可靠通道积压超过阈值时只丢弃过期的移动/滚轮，按键与心跳继续排队送达。
// 按消息类型判断而非通道标签，避免把所有事件塞进同一通道时背压失效。
const SEND_BACKPRESSURE_BYTES = 512 * 1024
const DISPOSABLE_TYPES = new Set(['move', 'wheel'])
let lastSendErrorAt = 0

/**
 * 通用数据通道发送：对象序列化为 JSON，仅在 open 状态写入通道。
 * 积压超过阈值时丢弃过期移动/滚轮，按键与心跳保持送达；
 * 序列化与写入失败的日志按 3 秒限流。
 * @param {RTCDataChannel} channel
 * @param {string|object} data
 */
function sendMessage(channel, data) {
    if (!channel || channel.readyState !== 'open') return
    try {
        if (typeof channel.bufferedAmount === 'number' &&
            channel.bufferedAmount > SEND_BACKPRESSURE_BYTES) {
            let evt = data
            if (typeof data === 'string') {
                try { evt = JSON.parse(data) } catch (e) { evt = null }
            }
            if (evt && DISPOSABLE_TYPES.has(evt.t)) return
        }
        const msg = typeof data === 'string' ? data : JSON.stringify(data)
        channel.send(msg)
    } catch (err) {
        const now = Date.now()
        if (now - lastSendErrorAt >= 3000) {
            lastSendErrorAt = now
            AppLog.error('RTC', '发送键鼠指令失败：' + err.message)
        }
    }
}
