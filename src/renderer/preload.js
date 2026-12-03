const {contextBridge, ipcRenderer, webUtils} = require('electron/renderer')

/**
 * IPC 回调缓存
 * 按通道集中存放渲染层注入的回调函数；所有 ipcRenderer 监听器在 preload 加载时一次性注册，
 * 收到主进程推送后查表调用对应回调，页面只需替换函数引用即可切换处理逻辑。
 */
const ipcHandlers = {
    traceShow: null,     // trace-show 通道的日志追踪显示回调
    rtcRecv: null,       // rtc-recv 通道的 RTC offer 接收回调
    rtcCallback: null,   // rtc-callback 通道的 RTC answer 接收回调
    rtcExit: null,       // rtc-exit 通道的 RTC 退出回调
    disconnectControlled: null,  // disconnect-controlled 通道的被控端主动断开回调
    nativeFrame: null    // native-frame 通道的无光标采集帧回调
}

// ========== 全局 IPC 监听：preload 加载时一次性注册，收到推送后转发给缓存回调 ==========

ipcRenderer.on('trace-show', (_, trace) => {
    if (ipcHandlers.traceShow) ipcHandlers.traceShow(trace)
})

ipcRenderer.on('rtc-recv', (_, payload) => {
    if (ipcHandlers.rtcRecv) ipcHandlers.rtcRecv(payload)
})

ipcRenderer.on('rtc-callback', (_, payload) => {
    if (ipcHandlers.rtcCallback) ipcHandlers.rtcCallback(payload)
})

ipcRenderer.on('rtc-exit', () => {
    if (ipcHandlers.rtcExit) ipcHandlers.rtcExit()
})

ipcRenderer.on('disconnect-controlled', () => {
    if (ipcHandlers.disconnectControlled) ipcHandlers.disconnectControlled()
})

ipcRenderer.on('native-frame', (_, data) => {
    if (ipcHandlers.nativeFrame) ipcHandlers.nativeFrame(data)
})

// Windows 原生透明窗口收到拖放或点击选择的文件后，转成页面可监听的 file-drop
ipcRenderer.on('native-file-drop', (_, paths) => {
    const el = document.getElementById('uploadDom')
    if (el && Array.isArray(paths) && paths.length) {
        el.dispatchEvent(new CustomEvent('file-drop', {detail: paths}))
    }
})

// ========== 通过 contextBridge 暴露到 window.ea 的 API ==========

contextBridge.exposeInMainWorld('ea', {
    // ----- 单向发送：ipcRenderer.send，不等待返回值 -----

    // 节点管理：增删改节点后由主进程持久化
    addNode: (node) => ipcRenderer.send('addNode', node),
    updateNode: (node) => ipcRenderer.send('updateNode', node),
    delNode: (node) => ipcRenderer.send('delNode', node),

    // 消息发送：文本与文件分别走 sendT / sendF；addrs 为页面选定的目标节点地址列表
    sendT: (text, addrs) => ipcRenderer.send('sendT', text, addrs),
    sendF: (file, addrs) => ipcRenderer.send('sendF', file, addrs),

    // 配置与追踪项保存：路径、节点名及日志追踪记录
    saveFolderPath: (path) => ipcRenderer.send('saveFolderPath', path),
    saveNodeName: (nodeName) => ipcRenderer.send('saveNodeName', nodeName),
    addTrace: (trace) => ipcRenderer.send('addTrace', trace),
    clearTrace: () => ipcRenderer.send('clearTrace'),
    showItem: (fileName) => ipcRenderer.send('showItem', fileName),

    // RTC 建连：viewOtherNode 发起，callbackViewNode 应答
    viewOtherNode: (node, data) => ipcRenderer.send('viewOtherNode', node, data),
    callbackViewNode: (node, data) => ipcRenderer.send('callbackViewNode', node, data),

    // 窗口控制：最大化、最小化、还原
    maximize: () => ipcRenderer.send('maximize'),
    minimize: () => ipcRenderer.send('minimize'),
    unmaximize: () => ipcRenderer.send('unmaximize'),
    restore: () => ipcRenderer.send('restore'),

    // 键鼠控制：启动、准备、停止远端输入采集
    monitorInput: (payload) => ipcRenderer.send('monitorInput', payload),
    prepareInput: () => ipcRenderer.send('prepareInput'),
    stopInput: () => ipcRenderer.send('stopInput'),

    // 密钥相关：保存本地密钥
    saveMySecret: (secretKey) => ipcRenderer.send('saveMySecret', secretKey),

    // ----- 异步请求：ipcRenderer.invoke，返回主进程处理结果 -----

    getNodes: () => ipcRenderer.invoke('get-nodes'),
    getSaveFolderPath: () => ipcRenderer.invoke('get-save-folder-path'),
    getNodeName: () => ipcRenderer.invoke('get-node-name'),
    getTraces: () => ipcRenderer.invoke('get-traces'),
    copyText: (text) => ipcRenderer.invoke('copy-text', text),
    // 会话剪贴板互通：读取/写入系统剪贴板文本
    getClipboardText: () => ipcRenderer.invoke('get-clipboard-text'),
    setClipboardText: (text) => ipcRenderer.invoke('copy-text', text),
    selectFiles: () => ipcRenderer.invoke('select-files'),
    selectSaveFolder: () => ipcRenderer.invoke('select-save-folder'),
    getMySecret: () => ipcRenderer.invoke('get-my-secret'),
    getPublicIPv6: () => ipcRenderer.invoke('get-public-ipv6'),
    // 开机自启动与屏幕常亮：invoke 返回实际生效状态，供开关回弹
    getAutoLaunch: () => ipcRenderer.invoke('get-auto-launch'),
    setAutoLaunch: (on) => ipcRenderer.invoke('set-auto-launch', on),
    getKeepAwake: () => ipcRenderer.invoke('get-keep-awake'),
    setKeepAwake: (on) => ipcRenderer.invoke('set-keep-awake', on),
    // 无光标采集：返回是否启动成功，失败回退 getDisplayMedia
    nativeCaptureStart: () => ipcRenderer.invoke('native-capture-start'),
    nativeCaptureStop: () => ipcRenderer.invoke('native-capture-stop'),
    // 被控会话留痕：读取注入器操作统计（销毁后返回最后一次会话快照）
    getInputSummary: () => ipcRenderer.invoke('get-input-summary'),

    // ----- 主进程推送监听：注入回调到 ipcHandlers，由全局监听器调用 -----

    /** 设置日志追踪回调，trace-show 推送时调用 */
    onTraceShow: (callback) => {
        ipcHandlers.traceShow = callback
    },
    /** 设置 RTC offer 接收回调，rtc-recv 推送时调用 */
    rtcRecv: (callback) => {
        ipcHandlers.rtcRecv = callback
    },
    /** 设置 RTC answer 接收回调，rtc-callback 推送时调用 */
    rtcCallback: (callback) => {
        ipcHandlers.rtcCallback = callback
    },
    /** 设置 RTC 退出回调，rtc-exit 推送时调用 */
    rtcExit: (callback) => {
        ipcHandlers.rtcExit = callback
    },

    /** 设置被控端主动断开回调，disconnect-controlled 推送时调用 */
    onDisconnectControlled: (callback) => {
        ipcHandlers.disconnectControlled = callback
    },
    /** 设置原生无光标采集帧回调，收到主进程推送的 JPEG Buffer 时调用 */
    onNativeFrame: (callback) => {
        ipcHandlers.nativeFrame = callback
    },

    /** 清空全部 IPC 回调，页面卸载时调用，使全局监听器持有的引用全部置空 */
    clearAllIpcCallbacks: () => {
        ipcHandlers.traceShow = null
        ipcHandlers.rtcRecv = null
        ipcHandlers.rtcCallback = null
        ipcHandlers.rtcExit = null
        ipcHandlers.disconnectControlled = null
        ipcHandlers.nativeFrame = null
    },

    // ----- 拖拽上传：将拖入的文件路径通过 file-drop 自定义事件交给页面 -----

    /**
     * 报告上传区相对窗口内容区的位置与尺寸，供 Windows 原生透明接收窗口对齐。
     * @param {{left:number, top:number, width:number, height:number}} rect
     */
    reportDropRect: (rect) => ipcRenderer.send('drop-rect', rect),

    /**
     * 为指定元素绑定拖拽监听，拖放后用 webUtils.getPathForFile 取路径并派发 file-drop 事件
     * @param {string} elementId - 拖拽区域 DOM 元素 ID
     */
    bindDropArea: (elementId) => {
        const el = document.getElementById(elementId)
        if (!el) return

        // 拖拽经过：阻止默认行为并高亮拖拽区域
        el.addEventListener('dragover', (e) => {
            e.preventDefault()
            el.style.borderColor = 'var(--brand)'
            el.style.background = 'var(--brand-soft)'
        })

        // 拖拽离开：还原边框与背景样式
        el.addEventListener('dragleave', () => {
            el.style.borderColor = 'var(--border-strong)'
            el.style.background = 'var(--bg-muted)'
        })

        // 拖拽放下：还原样式，取所有文件路径并派发 file-drop 自定义事件
        el.addEventListener('drop', (e) => {
            e.preventDefault()
            el.style.borderColor = 'var(--border-strong)'
            el.style.background = 'var(--bg-muted)'

            const files = Array.from(e.dataTransfer.files)
            const paths = files.map(file => webUtils.getPathForFile(file))
            el.dispatchEvent(new CustomEvent('file-drop', {detail: paths}))
        })
    }
})
