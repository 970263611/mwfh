// 发起方 PeerConnection 和 DataChannel
let pc, dc, dcMove
// 应答方 PeerConnection 和 DataChannel
let pc_, dc_, dcMove_

// 双通道：控制事件（点击/键盘/心跳/释放）必须可靠有序；
// 高频移动/滚轮过期即丢，走无序不可靠通道，避免弱网丢包堵住 SCTP 缓冲区。
const CH_CTRL = 'mwfh-ctrl'
const CH_MOVE = 'mwfh-move'
const LOSSY_TYPES = new Set(['move', 'wheel'])

// ========== 连接保活与掉线检测 ==========
// 数据通道每 1 秒互发心跳；连续 3 秒收不到即判定对方掉线，
// 替代单纯依赖 ICE 状态变化（异常退出时往往要十几秒甚至更久才感知）。
const HB_INTERVAL = 1000
const HB_TIMEOUT = 2000
const HB_CHECK_INTERVAL = 200
const HB_HANDSHAKE_TIMEOUT = 5000   // 刚建连时给对方 5 秒握手，期间不判超时

let hbSendTimer = null
let hbCheckTimer = null
let hbLastAt = 0       // 0 = 尚未收到对方心跳，此时不判定超时
let hbStartedAt = 0
let hbRole = null      // 'watch' 主控端 | 'controlled' 被控端
let hbClosing = false  // 防止心跳与 ICE 状态重复触发断开

/**
 * 通道可能已在 ondatachannel 回调前就 open（onopen 事件不再触发），
 * 统一处理：已 open 立即启动，否则挂 onopen 等待。
 */
function startHeartbeatWhenOpen(channel, role) {
    if (!channel) return
    const start = () => {
        AppLog.success('RTC', '数据通道建立成功')
        heartbeatStart(role)
    }
    if (channel.readyState === 'open') start()
    else channel.onopen = start
}

/** 消费保活消息，返回 true 表示已被处理、不再向上层传递 */
function heartbeatConsume(raw) {
    let msg
    try {
        msg = typeof raw === 'string' ? JSON.parse(raw) : raw
    } catch (e) {
        return false
    }
    if (!msg || (msg.t !== 'hb' && msg.t !== 'bye')) return false

    if (msg.t === 'bye') {
        AppLog.warn('RTC', '对方已断开连接')
        heartbeatTriggerDisconnect()
    } else {
        hbLastAt = Date.now()
    }
    return true
}

/** 保活检测：超时未收到对端心跳立即断开 */
function heartbeatCheck() {
    if (!hbRole || hbClosing) return
    const now = Date.now()
    // 对方心跳还没到：给足握手时间，不误判刚建立的连接
    if (hbLastAt === 0) {
        if (now - hbStartedAt > HB_HANDSHAKE_TIMEOUT) {
            AppLog.warn('RTC', '等待对方心跳超时，判定连接失败')
            heartbeatTriggerDisconnect()
        }
        return
    }
    if (now - hbLastAt > HB_TIMEOUT) {
        AppLog.warn('RTC', '连接心跳超时，判定对方已掉线')
        heartbeatTriggerDisconnect()
    }
}

/** 由心跳/对方通知触发的断开，回调页面统一清理流程 */
function heartbeatTriggerDisconnect() {
    if (hbClosing) return
    hbClosing = true
    const role = hbRole
    heartbeatStop()
    if (role === 'watch' && typeof disconnectWatch === 'function') disconnectWatch()
    else if (role === 'controlled' && typeof disconnectControlled === 'function') disconnectControlled()
}

/** 启动保活：role = watch（主控端）/ controlled（被控端） */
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
        sendMessage(ch, {t: 'hb', ts: Date.now()})
    }, HB_INTERVAL)
    hbCheckTimer = setInterval(heartbeatCheck, HB_CHECK_INTERVAL)
}

/** 停止全部保活定时器 */
function heartbeatStop() {
    if (hbSendTimer) clearInterval(hbSendTimer)
    if (hbCheckTimer) clearInterval(hbCheckTimer)
    hbSendTimer = null
    hbCheckTimer = null
    hbRole = null
}

/** 主动断开前通知对端，使两端同步退出，不必等 ICE 慢慢超时 */
function heartbeatNotifyPeer() {
    for (const ch of [dc, dc_]) {
        if (ch && ch.readyState === 'open') sendMessage(ch, {t: 'bye'})
    }
    heartbeatStop()
}

/**
 * 等待 ICE 候选收集完成
 * 收到候选后静默 200ms 即结束（无需死等 null），最长 1200ms 兜底
 * @param {RTCPeerConnection} peer
 * @returns {Promise<{sdp: RTCSessionDescription, candidates: RTCIceCandidate[]}>}
 */
function waitAllIceComplete(peer) {
    return new Promise((resolve) => {
        const allCandidates = []
        let finished = false
        let quietTimer = null

        const finish = (reason) => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            if (quietTimer) clearTimeout(quietTimer)
            peer.onicecandidate = null
            if (reason) AppLog.warn('RTC', reason)
            else AppLog.info('RTC', `ICE 候选收集完成（${allCandidates.length} 个）`)
            resolve({sdp: peer.localDescription, candidates: allCandidates})
        }

        // 最长等待，避免 STUN 无响应时一直卡住
        const timer = setTimeout(() => finish('ICE 候选收集超时，使用已收集候选'), 1200)

        peer.onicecandidate = (e) => {
            if (e.candidate) {
                allCandidates.push(e.candidate)
                // 候选静默即认为收集完毕，缩短建连等待
                if (quietTimer) clearTimeout(quietTimer)
                quietTimer = setTimeout(() => finish(), 200)
            } else {
                // 明确收到收集完成信号
                finish()
            }
        }
    })
}

// ========== 发起方（主控端，观看对方屏幕） ==========

/** 统一的 RTC 配置：预建候选池 + 单条传输通道，缩短建连时间 */
function rtcConfig() {
    return {
        iceServers: [{urls: 'stun:stun.l.google.com:19302'}],
        iceTransportPolicy: 'all',
        iceCandidatePoolSize: 2,
        bundlePolicy: 'max-bundle'
    }
}

/**
 * 监听连接状态。failed/closed 是终态，立即清理；
 * disconnected 常是网络抖动或建连期的瞬时状态，延迟 5 秒复查，恢复则取消，
 * 避免刚连上就被瞬时状态误判断开。应用层心跳负责真正的掉线感知。
 */
function watchPeerState(peer, onDisconnect) {
    let notified = false
    let disconnectTimer = null

    const fire = () => {
        if (notified) return
        notified = true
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
            }, 5000)
        } else if (state === 'connected' && disconnectTimer) {
            clearTimeout(disconnectTimer)
            disconnectTimer = null
        }
    }
    peer.oniceconnectionstatechange = () => check(peer.iceConnectionState)
    peer.onconnectionstatechange = () => check(peer.connectionState)
}

/**
 * 发起 RTC 连接（发起方）
 * @param {object} node - 对方节点信息
 * @param {HTMLVideoElement} videoDom - 视频播放元素
 */
async function startRtc(node, videoDom) {
    pc = new RTCPeerConnection(rtcConfig())
    watchPeerState(pc, () => disconnectWatch())

    // 控制通道：可靠有序，点击/按键/心跳/释放不允许丢失。
    // 移动通道：无序 + maxRetransmits=0，高频坐标过期即丢，弱网下不会堵住 SCTP 队列。
    // 之前把 ordered:true 与 maxRetransmits:0 混在一条通道，丢包后有序通道队头阻塞，
    // down/up 与心跳全部卡住 —— 表现为点击失效、画面卡顿、连接假死。
    dc = pc.createDataChannel(CH_CTRL, {ordered: true})
    dcMove = pc.createDataChannel(CH_MOVE, {ordered: false, maxRetransmits: 0})
    startHeartbeatWhenOpen(dc, 'watch')
    dc.onmessage = (ev) => {
        if (heartbeatConsume(ev.data)) return
        AppLog.success('RTC', '数据通道接收消息：' + ev.data)
    }
    dc.onerror = (err) => AppLog.error('RTC', '数据通道异常：' + err.message)

    // 手动创建视频收发器，声明只接收视频（发起方不发送自己的画面）
    pc.addTransceiver('video', {direction: 'recvonly'})

    // 接收远端视频轨道
    const remoteStream = new MediaStream()
    pc.ontrack = (e) => {
        AppLog.success('RTC', '收到远端轨道：' + e.track.kind)
        remoteStream.addTrack(e.track)
        videoDom.srcObject = remoteStream
        videoDom.play().catch(err => AppLog.error('RTC', '播放异常：' + err.message))
    }

    // 创建 offer 并收集 ICE
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    const signalData = await waitAllIceComplete(pc)
    // 通过 HTTP 信令发送 offer 给对方
    window.ea.viewOtherNode(node, JSON.stringify(signalData))
}

/**
 * 发起方接收对方的 answer
 * @param {object} screen - 对方屏幕尺寸 {width, height}
 * @param {object} param1 - {sdp, candidates}
 */
async function handleRemoteAnswer(screen, {sdp, candidates}) {
    await pc.setRemoteDescription(new RTCSessionDescription(sdp))
    // 添加对方的 ICE 候选
    for (const cand of candidates) {
        await pc.addIceCandidate(new RTCIceCandidate(cand))
    }
    // 连接成功，最大化窗口
    window.ea.maximize()
    // 保存远端屏幕尺寸
    setRemoteScreen(screen)
    // 更新键鼠监听的坐标映射基准
    if (typeof updateRemoteDisplay === 'function') {
        updateRemoteDisplay(screen.width, screen.height)
    }
}

// ========== 应答方（被控端，被对方观看） ==========

/**
 * 屏幕共享编码质量：默认 WebRTC 按"运动视频"编码且带宽估计保守，
 * 会自适应降分辨率 + 压低码率，屏幕上文字被压糊。这里强制：
 * - contentHint='detail'：编码器优先保细节（文字/线条），而非帧率
 * - maxBitrate 10Mbps、minBitrate 2Mbps：给屏幕内容足够码率
 * - degradationPreference='maintain-resolution'：弱网降帧不降分辨率
 * - scaleResolutionDownBy=1：禁止二次降采样
 * 失败只记日志，绝不影响建连。
 * @param {MediaStreamTrack} track
 * @param {RTCRtpSender} sender
 */
function applyVideoQuality(track, sender) {
    try {
        if (track && 'contentHint' in track) track.contentHint = 'detail'
    } catch (e) {
        AppLog.warn('RTC', '设置屏幕内容提示失败：' + e.message)
    }
    try {
        if (!sender || typeof sender.getParameters !== 'function' ||
            typeof sender.setParameters !== 'function') return
        const params = sender.getParameters()
        if (!params.encodings || !params.encodings.length) params.encodings = [{}]
        params.degradationPreference = 'maintain-resolution'
        for (const enc of params.encodings) {
            enc.maxBitrate = 10000000
            enc.minBitrate = 2000000
            enc.scaleResolutionDownBy = 1
            enc.maxFramerate = 30
        }
        sender.setParameters(params).catch(err => {
            AppLog.warn('RTC', '视频编码参数未生效：' + err.message)
        })
    } catch (e) {
        AppLog.warn('RTC', '设置视频编码参数失败：' + e.message)
    }
}

/**
 * 应答方处理收到的 offer
 * @param {string} name - 对方节点名称
 * @param {string} addr - 对方地址
 * @param {string} secret - 对方密钥
 * @param {object} param3 - {sdp, candidates}
 */
async function handleRemoteOffer(name, addr, secret, {sdp, candidates}) {
    // 收到请求立即预热注入器并提示用户，不等选屏与 ICE 完成
    if (window.ea && typeof window.ea.prepareInput === 'function') window.ea.prepareInput()
    enterControlledMode(name)

    pc_ = new RTCPeerConnection(rtcConfig())
    watchPeerState(pc_, () => disconnectControlled())

    // 监听数据通道（对方创建的两条通道）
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
            // 心跳/对方断开通知在此消费，不转发给键鼠注入
            if (heartbeatConsume(ev.data)) return
            window.ea.monitorInput(ev.data)
        }
    }

    // 1. 载入对方的 offer 和 ICE 候选
    await pc_.setRemoteDescription(new RTCSessionDescription(sdp))
    for (const cand of candidates) {
        await pc_.addIceCandidate(new RTCIceCandidate(cand))
    }

    // 2. 获取屏幕视频流并添加到 PeerConnection
    let localStream
    try {
        localStream = await navigator.mediaDevices.getDisplayMedia({
            video: {
                frameRate: {ideal: 30, max: 30},
                width: {ideal: 2560},
                height: {ideal: 1440}
            },
            audio: false
        })
        for (const track of localStream.getTracks()) {
            const sender = pc_.addTrack(track, localStream)
            if (track.kind === 'video') applyVideoQuality(track, sender)
        }
    } catch (err) {
        AppLog.error('RTC', err.message)
        return
    }

    // 3. 创建 answer 并收集 ICE
    const answer = await pc_.createAnswer()
    await pc_.setLocalDescription(answer)
    const signalData = await waitAllIceComplete(pc_)

    // 通过 HTTP 信令发送 answer 给对方
    window.ea.callbackViewNode({name, addr, secret}, JSON.stringify(signalData))

    // 最小化窗口（选屏完成后才最小化，保证用户能看到选屏弹窗）
    window.ea.minimize()
}

/** 发起方关闭连接 */
function rtcPcClose() {
    heartbeatNotifyPeer()
    peerClose(pc).then(() => window.ea.unmaximize())
}

/** 应答方关闭连接 */
async function rtcPc_Close() {
    heartbeatNotifyPeer()
    // finally 而非 then：确保无论关闭过程是否异常，窗口与光标都能回到正常态
    peerClose(pc_).finally(() => window.ea.restore())
}

/**
 * 分层异步关闭 PeerConnection，避免 DtlsTransport 报错
 * 顺序：关数据通道 → 停媒体轨道 → 关连接
 * @param {RTCPeerConnection|null} peer
 */
async function peerClose(peer) {
    if (!peer) return

    try {
        // 关闭所有数据通道
        const dcList = peer.dataChannels ? [...peer.dataChannels] : []
        for (const dc of dcList) {
            try {
                if (dc.readyState !== 'closed') dc.close()
            } catch (e) {
            }
        }

        // 停止发送轨道（屏幕共享等）
        peer.getSenders().forEach(sender => {
            try {
                if (sender.track) sender.track.stop()
                sender.replaceTrack(null)
            } catch (e) {
            }
        })

        // 停止接收轨道
        peer.getReceivers().forEach(receiver => {
            try {
                if (receiver.track) receiver.track.stop()
            } catch (e) {
            }
        })

        // 最后关闭连接
        peer.close()
    } catch (err) {
        AppLog.error('RTC', `关闭异常：${err.message}`)
    }
}

// ========== 数据通道发送封装 ==========

/** 发起方通过数据通道发送消息；移动/滚轮走不可靠通道，其余走可靠控制通道 */
function rtcDcSendMessage(data) {
    const msg = typeof data === 'string' ? data : JSON.stringify(data)
    let evt = null
    try { evt = JSON.parse(msg) } catch (e) { /* 非 JSON 一律走可靠通道 */ }
    const ch = evt && LOSSY_TYPES.has(evt.t) ? dcMove : dc
    // 不可靠通道尚未 open 时退回控制通道，避免建连瞬间首个移动丢失且无后续刷新
    sendMessage(ch && ch.readyState === 'open' ? ch : dc, msg)
}

/**
 * 通用数据通道发送
 * @param {RTCDataChannel} channel
 * @param {string|object} data
 */
function sendMessage(channel, data) {
    // 必须是 open 状态才能发送
    if (channel && channel.readyState === 'open') {
        try {
            // 对象自动转 JSON 字符串
            const msg = typeof data === 'string' ? data : JSON.stringify(data)
            channel.send(msg)
        } catch (err) {
            AppLog.error('RTC', '发送数据通道消息异常：' + err.message)
        }
    }
}
