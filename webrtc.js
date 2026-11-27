// 发起方 PeerConnection 和 DataChannel
let pc, dc, dcMove
// 应答方 PeerConnection 和 DataChannel
let pc_, dc_, dcMove_

// 会话代次：每次新建 PeerConnection 递增。旧 peer 的 closed/failed 终态事件
// 是异步投递的，若延迟到新会话建连后才到达，其 watchPeerState 回调会误把
// 新会话断开 —— 表现为"第一次控制能用，断开后再控制就失效"。
let sessionSeq = 0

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
 * 候选是否可用于通信。
 * macOS 上 Docker/VMware 会创建 bridge100 等虚拟网卡，WebRTC 对其私网地址
 * （192.168.252.x）与 ULA IPv6（fda2:…）发 STUN binding 只会超时刷屏；
 * 更严重的是这些不可达候选会被发给对端，ICE 可能选中虚拟网卡链路，
 * 视频能通但数据通道半通 —— 表现为控制失效、被控端收不到注入所以鼠标不隐藏。
 * 统一过滤：loopback、link-local、ULA 一律丢弃，只保留物理网卡地址与公网地址。
 * @param {RTCIceCandidate} cand
 */
function isUsableCandidate(cand) {
    if (!cand) return false
    const line = (typeof cand.candidate === 'string' ? cand.candidate : '') || ''
    // 候选格式：candidate:<foundation> <comp> <proto> <prio> <addr> <port> typ <type>
    // 部分浏览器提供 candidate.address，优先取它以适配无 candidate 字符串的 mock。
    const addr = (typeof cand.address === 'string' && cand.address) ? cand.address
        : (line.split(/\s+/)[4] || '')
    if (!addr) return true
    const ip = addr.replace(/^\[|\]$/g, '')
    // loopback：127.0.0.0/8、::1
    if (/^127\./.test(ip) || ip === '::1') return false
    // link-local：169.254.0.0/16、fe80::/10
    if (/^169\.254\./.test(ip) || /^fe[89ab]/i.test(ip)) return false
    // 唯一本地地址 ULA：fc00::/7（fda2:… 即此类），公网不可路由
    if (/^f[cd]/i.test(ip)) return false
    return true
}

/**
 * 等待 ICE 候选收集完成
 * 收到候选后静默 200ms 即结束（无需死等 null），最长 1200ms 兜底。
 * 收集时就地过滤虚拟网卡候选，避免不可达地址发给对端导致选错链路。
 * @param {RTCPeerConnection} peer
 * @returns {Promise<{sdp: RTCSessionDescription, candidates: RTCIceCandidate[]}>}
 */
function waitAllIceComplete(peer) {
    return new Promise((resolve) => {
        const allCandidates = []
        let dropped = 0
        let finished = false
        let quietTimer = null

        const finish = (reason) => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            if (quietTimer) clearTimeout(quietTimer)
            peer.onicecandidate = null
            if (reason) AppLog.warn('RTC', reason)
            else AppLog.info('RTC', `ICE 候选收集完成（${allCandidates.length} 个${dropped ? `，过滤虚拟网卡 ${dropped} 个` : ''}）`)
            resolve({sdp: peer.localDescription, candidates: allCandidates})
        }

        // 最长等待，避免 STUN 无响应时一直卡住
        const timer = setTimeout(() => finish('ICE 候选收集超时，使用已收集候选'), 1200)

        peer.onicecandidate = (e) => {
            if (e.candidate) {
                if (!isUsableCandidate(e.candidate)) {
                    dropped++
                    return
                }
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

/**
 * 统一的 RTC 配置。
 * 不使用公网 STUN：项目节点通过局域网 HTTP 发现，公网走 getPublicIPv6 直连，
 * 两者靠 host 候选即可建连。配 STUN 反而会让 Chromium 对每个网卡
 * （含 Docker/VMware 的 bridge100 虚拟网卡）发 binding 请求，
 * 在私网/ULA 地址上必然超时刷 ERROR 日志，且拖慢候选收集。
 * 候选池降为 0，避免建连前预创建时反复触发上述探测。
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
 * 监听连接状态。failed/closed 是终态，立即清理；
 * disconnected 常是网络抖动或建连期的瞬时状态，延迟 5 秒复查，恢复则取消，
 * 避免刚连上就被瞬时状态误判断开。应用层心跳负责真正的掉线感知。
 */
function watchPeerState(peer, onDisconnect) {
    const mySession = sessionSeq
    let notified = false
    let disconnectTimer = null

    const fire = () => {
        if (notified) return
        notified = true
        // 已断开的旧会话延迟事件不得影响当前会话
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
    sessionSeq++
    hbClosing = false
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
 * - maxBitrate 30Mbps：4K 屏幕内容（文字/线条）在局域网需要远高于视频的码率，
 *   10Mbps 上限会把细节压糊；上限只是天花板，带宽不足时带宽估计仍会自动下调
 * - minBitrate 0：不强制 2Mbps 下限，弱网时低下限会避免"码率下不去→拥塞→更糊"的恶性循环
 * - degradationPreference='maintain-resolution'：弱网降帧不降分辨率
 * - scaleResolutionDownBy=1：禁止二次降采样，保住源分辨率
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
            enc.maxBitrate = 30000000
            // 不设 minBitrate：Chrome 默认 0，强制下限只会让弱网拥塞时码率下不去。
            // 若 getParameters 返回了旧的 2Mbps 下限，显式清零，避免沿用糊画面的配置。
            enc.minBitrate = 0
            enc.scaleResolutionDownBy = 1
            enc.maxFramerate = 30
        }
        sender.setParameters(params).then(() => {
            AppLog.success('RTC', '屏幕编码已优化：30Mbps 上限 / 保分辨率 / 30fps')
        }).catch(err => {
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

    sessionSeq++
    hbClosing = false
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
        // 不把分辨率钉死在 2560×1440：4K 屏与 Retina 屏会被主动降采样到该尺寸，
        // 源画面先糊，局域网码率再高也救不回来。ideal 请求原生 4K，
        // 屏幕本身更小则浏览器按实际分辨率给，不强制放大。
        localStream = await navigator.mediaDevices.getDisplayMedia({
            video: {
                frameRate: {ideal: 30, max: 30},
                width: {ideal: 3840},
                height: {ideal: 2160}
            },
            audio: false
        })
        for (const track of localStream.getTracks()) {
            const sender = pc_.addTrack(track, localStream)
            if (track.kind === 'video') applyVideoQuality(track, sender)
        }
    } catch (err) {
        AppLog.error('RTC', '屏幕采集失败：' + err.message)
        // enterControlledMode 已显示被控遮罩、prepareInput 已预热注入器。
        // 直接 return 会让界面永久卡在"正在被控制"且点断开无效 —— 必须统一清理。
        if (typeof disconnectControlled === 'function') disconnectControlled()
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
    peerClose(pc, 'watch').then(() => window.ea.unmaximize())
}

/** 应答方关闭连接 */
async function rtcPc_Close() {
    heartbeatNotifyPeer()
    // finally 而非 then：确保无论关闭过程是否异常，窗口与光标都能回到正常态
    peerClose(pc_, 'controlled').finally(() => window.ea.restore())
}

/**
 * 分层异步关闭 PeerConnection，避免 DtlsTransport 报错
 * 顺序：关数据通道 → 停媒体轨道 → 关连接
 * @param {RTCPeerConnection|null} peer
 * @param {'watch'|'controlled'} [side] - 主动断开时指定，避免清空另一侧的引用
 */
async function peerClose(peer, side) {
    if (!peer) return

    try {
        // 先解绑事件回调：peer.close() 触发的 closed 终态是异步投递的，
        // 若留着 watchPeerState 的监听，事件可能在下一次会话建连后才到达，
        // 旧回调无条件执行 disconnectWatch/disconnectControlled，把新会话断开。
        for (const key of [
            'onicecandidate', 'ondatachannel', 'ontrack',
            'oniceconnectionstatechange', 'onconnectionstatechange',
            'onicegatheringstatechange', 'onnegotiationneeded'
        ]) {
            try { peer[key] = null } catch (e) { /* 只读属性忽略 */ }
        }

        // 标准 RTCPeerConnection 没有 dataChannels 属性（Electron/Chromium 也没有），
        // 旧代码从这里取列表永远是空数组，通道只能等 peer.close() 被动关闭。
        // 改为关闭模块持有的全部四条通道引用，保证断开后对端不再收到任何消息。
        for (const ch of [dc, dcMove, dc_, dcMove_]) {
            try {
                if (ch && ch.readyState !== 'closed') ch.close()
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
    } finally {
        // 清掉本会话全部引用：心跳发送、bye 通知、下次关闭都不再碰旧通道。
        // 不区分 side 时按 peer 身份判断，兼容测试与内部直接调用。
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
