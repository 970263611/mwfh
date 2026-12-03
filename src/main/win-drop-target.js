'use strict'

/**
 * Windows 原生透明拖放接收窗口。
 *
 * 背景：应用以 requireAdministrator 提权运行（高完整性级别），Explorer 是中等
 * 完整性级别，WM_DROPFILES 从低级别发往高级别窗口会被 UIPI 丢弃；Electron 又
 * 用 OLE IDropTarget 接收拖放，ChangeWindowMessageFilterEx 对它不起作用。结果是
 * 提权后右键系统菜单能点，但文件拖不进上传区。
 *
 * 方案：另建一个属于本进程的原生 HWND 覆盖上传区，设置 WS_EX_ACCEPTFILES 并
 * DragAcceptFiles，让 Explorer 走传统 WM_DROPFILES 路径投递到这个自有窗口；
 * 对该窗口单独放行 WM_DROPFILES / WM_COPYGLOBALDATA / WM_COPYDATA 三个消息，
 * 绕过 UIPI。三个决定成败的细节：
 *   1) DragAcceptFiles 内部 RegisterDragDrop 要求 COM 处于 STA，主线程必须
 *      OleInitialize，否则注册静默失败、消息永远不到；
 *   2) 分层窗口里颜色键色/alpha=0 的像素会让鼠标穿透，窗口不绘制任何内容时
 *      用颜色键透明等于整块失效，必须用非零 alpha（2）；
 *   3) 不能带 WS_EX_NOACTIVATE，否则 OLE 拖放命中测试跳过该窗口。
 * 窗口分层透明、不进任务栏，点击也由它接管并复用「选择文件」流程，因此不影响
 * 原有点击上传。非 Windows 或原生初始化失败时整条路径静默禁用，页面继续使用
 * webUtils 的标准拖放实现。
 */

const {ipcMain, screen} = require('electron')

const ctx = require('../core/context')
const logger = require('../core/logger')

// Win32 消息与样式常量
const WM_DROPFILES = 0x0233
const WM_NCHITTEST = 0x0084
const HTCLIENT = 1
const WM_LBUTTONUP = 0x0202
const WM_MOUSEMOVE = 0x0200
const WM_COPYGLOBALDATA = 0x0049
const WM_COPYDATA = 0x004A
const MSGFLT_ALLOW = 1
const WS_POPUP = 0x80000000
const WS_EX_ACCEPTFILES = 0x00000010
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_LAYERED = 0x00080000
const LWA_ALPHA = 0x00000002
const ERROR_CLASS_ALREADY_EXISTS = 1410
const S_OK = 0
const S_FALSE = 1
const RPC_E_CHANGED_MODE = 0x80010106
const SWP_NOACTIVATE = 0x0010
const SWP_SHOWWINDOW = 0x0040
// Win64 下 HWND 是 64 位指针：HWND_TOPMOST=(HWND)-1=0xFFFFFFFFFFFFFFFF、
// HWND_NOTOPMOST=(HWND)-2。写成 0xFFFFFFFF 会被系统当成无效窗口句柄校验，
// SetWindowPos 直接报 ERROR_INVALID_WINDOW_HANDLE(1400)——errno 日志实锤过。
// 值超出 JS Number 安全范围，必须用 BigInt 传给 koffi 的 uintptr。
const HWND_TOPMOST = 0xFFFFFFFFFFFFFFFFn
const HWND_NOTOPMOST = 0xFFFFFFFFFFFFFFFEn
const SW_HIDE = 0
const SW_SHOWNOACTIVATE = 4
const PM_REMOVE = 0x0001
const CLASS_NAME = 'MWFHDropTarget\0'
const DIAG_CLASS_NAME = 'MWFHDropDiagClass\0'

let started = false
let active = false
let hwnd = 0
let wndProcPtr = null
let pumpTimer = null
let syncTimer = null
let dropRect = null
let handlers = {}
let api = null
let lastError = ''
let lastSyncLogAt = 0
let lastPumpErrorAt = 0
let lastMoveLogAt = 0
let lastMsgStatAt = 0
let lastHitLogAt = 0
let lastPosLogAt = 0
let msgStat = {}
let oleInitedByUs = false

/** 把 JS 字符串转成 Win32 宽字符缓冲区（含结尾 NUL） */
function wide(text) {
    return Buffer.from(text + '\0', 'utf16le')
}

/**
 * 从 WM_DROPFILES 的 HDROP 里读出全部 Unicode 路径。
 * 先以 iFile=0xFFFFFFFF 查数量，再逐个查长度后取宽字符，最后 DragFinish 释放。
 */
function readDropFiles(hDrop) {
    const count = api.DragQueryFileW(hDrop, 0xFFFFFFFF, null, 0)
    if (!count || count === 0xFFFFFFFF) return []
    const paths = []
    for (let i = 0; i < count; i++) {
        const len = api.DragQueryFileW(hDrop, i, null, 0)
        if (!len) continue
        const buf = Buffer.alloc((len + 1) * 2)
        const got = api.DragQueryFileW(hDrop, i, buf, len + 1)
        // DragQueryFileW 返回字符数，Buffer.toString 的 end 是字节偏移，UTF-16 需乘 2
        if (got) paths.push(buf.toString('utf16le', 0, got * 2))
    }
    return paths
}

/** 窗口过程：只处理拖放文件与点击，其余交给默认过程 */
function wndProc(target, msg, wParam, lParam) {
    // 全量消息计数：每 5 秒汇总一次窗口实际收到的消息 ID。日志里能看到
    // 0x84(WM_NCHITTEST)、0x200(WM_MOUSEMOVE)、0x233(WM_DROPFILES) 分别有没有到，
    // 一次区分三种卡点：完全没消息=窗口没盖到位置；有 NCHITTEST 没 DROP=OLE 源
    // 拒绝投递；有 DROP=前端派发问题。这是定位拖放最后一公里的关键证据。
    msgStat[msg] = (msgStat[msg] || 0) + 1
    const statNow = Date.now()
    if (statNow - lastMsgStatAt >= 5000) {
        lastMsgStatAt = statNow
        const summary = Object.keys(msgStat)
            .map((k) => `0x${Number(k).toString(16)}:${msgStat[k]}`)
            .join(' ')
        logger.info('DROP', '窗口消息统计 ' + summary)
        msgStat = {}
    }
    // 强制命中测试为客户区：分层窗口在部分系统（尤其云桌面/RDP 的虚拟显卡）
    // 下会被 DefWindowProc 判成 HTTRANSPARENT，导致拖放和点击全部穿透到下层。
    if (msg === WM_NCHITTEST) return HTCLIENT
    if (msg === WM_DROPFILES) {
        const paths = readDropFiles(wParam)
        api.DragFinish(wParam)
        logger.info('DROP', `收到 WM_DROPFILES：${paths.length} 个文件`, paths.join(' | '))
        if (paths.length && typeof handlers.onFiles === 'function') {
            try { handlers.onFiles(paths) } catch (err) { logger.error('DROP', '拖放文件派发失败', err) }
        }
        return 0
    }
    if (msg === WM_LBUTTONUP) {
        logger.info('DROP', '透明窗口收到点击，打开文件选择对话框')
        if (typeof handlers.onOpenDialog === 'function') {
            try { handlers.onOpenDialog() } catch (err) { logger.error('DROP', '透明窗口点击处理失败', err) }
        }
        return 0
    }
    // 命中诊断：拖放期间鼠标经过上传区会触发 WM_MOUSEMOVE。日志里出现这条
    // 而始终没有 WM_DROPFILES，说明窗口 hit-test 正常、是 OLE 投递或过滤的问题；
    // 连这条都没有，则是透明窗口没盖到位置或被别的窗口挡住。5 秒限流避免刷屏。
    if (msg === WM_MOUSEMOVE) {
        const now = Date.now()
        if (now - lastMoveLogAt >= 5000) {
            lastMoveLogAt = now
            logger.info('DROP', '鼠标命中透明窗口（hit-test 正常，拖放消息待投递）')
        }
    }
    return api.DefWindowProcW(target, msg, wParam, lParam)
}

/** 消息泵：每轮取走本窗口全部待处理消息，不阻塞 Electron 主线程 */
function pump() {
    if (!active || !hwnd) return
    try {
        while (api.PeekMessageW(api.msgBuf, hwnd, 0, 0, PM_REMOVE)) {
            api.TranslateMessage(api.msgBuf)
            api.DispatchMessageW(api.msgBuf)
        }
    } catch (err) {
        lastError = err.message
        const now = Date.now()
        if (now - lastPumpErrorAt >= 5000) {
            lastPumpErrorAt = now
            logger.warn('DROP', '消息泵异常：' + err.message)
        }
    }
}

/**
 * 把透明窗口对齐到上传区。页面报告的是 CSS 像素相对内容区坐标，
 * Electron 的 getContentBounds 返回 DIP，两者同基准；再乘显示缩放得到物理像素。
 * 主窗口隐藏或最小化时一并隐藏透明窗口，避免挡住其他程序。
 */
function sync() {
    if (!active || !hwnd || !api) return
    try {
        const win = ctx.win
        if (!win || win.isDestroyed() || win.isMinimized() || !win.isVisible() || !dropRect) {
            api.ShowWindow(hwnd, SW_HIDE)
            return
        }
        const bounds = win.getContentBounds()
        let scale = 1
        try {
            const display = screen.getDisplayMatching(win.getBounds())
            if (display && display.scaleFactor) scale = display.scaleFactor
        } catch { /* 屏幕信息不可用时按 100% 缩放处理 */ }
        const x = Math.round((bounds.x + dropRect.left) * scale)
        const y = Math.round((bounds.y + dropRect.top) * scale)
        const w = Math.max(1, Math.round(dropRect.width * scale))
        const h = Math.max(1, Math.round(dropRect.height * scale))
        // 主窗口在前台时透明窗口置顶，避免点击主窗口其他控件后它被盖住；
        // 主窗口失去前台则退回普通 Z 序，不挡其他程序的拖放与点击。
        let mainHandle = 0
        try {
            const handle = win.getNativeWindowHandle()
            if (handle && handle.length === 8) mainHandle = Number(handle.readBigUInt64LE(0))
        } catch { /* 原生句柄不可读时按非前台处理 */ }
        const foreground = !!(mainHandle && api.GetForegroundWindow() === mainHandle)
        // 拖文件经过上传区时前台可能仍是对面的 Explorer，单看前台会把透明窗口
        // 压回普通 Z 序而被 Electron 窗口盖住。鼠标在区域内时同样置顶。
        const cursor = {x: 0, y: 0}
        let inside = false
        try {
            if (api.GetCursorPos(cursor)) {
                inside = cursor.x >= x && cursor.x <= x + w && cursor.y >= y && cursor.y <= y + h
            }
        } catch { /* 取鼠标位置失败按前台状态处理 */ }
        const after = (foreground || inside) ? HWND_TOPMOST : HWND_NOTOPMOST
        // SetWindowPos 返回值不能忽略：16:57 包证实窗口停在创建时的 1x1@原点，
        // 说明此调用一直静默失败，而失败原因只能靠 GetLastError 还原。
        const posOk = api.SetWindowPos(hwnd, after, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW)
        if (!posOk) {
            const posNow = Date.now()
            if (posNow - lastPosLogAt >= 5000) {
                lastPosLogAt = posNow
                const err = api.GetLastError ? api.GetLastError() : 0
                logger.warn('DROP', `SetWindowPos 失败 errno=${err} 目标=(${x},${y}) ${w}x${h}`)
            }
        }
        // 读窗口真实位置：若系统对坐标做了 DPI 虚拟化缩放，实际位置会偏离目标，
        // 此时鼠标落在真实位置上而目标矩形判 inside=false，诊断必须以实际矩形为准。
        const actual = {left: x, top: y, right: x + w, bottom: y + h}
        try {
            const rect = {left: 0, top: 0, right: 0, bottom: 0}
            if (api.GetWindowRect(hwnd, rect) && rect.right > rect.left && rect.bottom > rect.top) {
                actual.left = rect.left
                actual.top = rect.top
                actual.right = rect.right
                actual.bottom = rect.bottom
            }
        } catch { /* 读不到按目标位置处理 */ }
        const insideActual = cursor.x >= actual.left && cursor.x <= actual.right &&
            cursor.y >= actual.top && cursor.y <= actual.bottom
        // 决定性诊断：鼠标在目标矩形或窗口真实矩形内时，查鼠标点位下实际命中的
        // 窗口与类名。命中的不是本窗口→被谁挡/DPI 错位一目了然；是本窗口却仍无
        // 拖放消息→卡点在 OLE 投递层。
        if ((inside || insideActual) && api.WindowFromPoint && api.GetClassNameW) {
            try {
                const hitNow = Date.now()
                if (hitNow - lastHitLogAt >= 5000) {
                    lastHitLogAt = hitNow
                    const hit = api.WindowFromPoint(cursor)
                    const nameBuf = Buffer.alloc(256 * 2)
                    const got = api.GetClassNameW(hit, nameBuf, 256)
                    const cls = got ? nameBuf.toString('utf16le', 0, got * 2) : '?'
                    logger.info('DROP',
                        `命中诊断：鼠标(${cursor.x},${cursor.y}) 目标区=${inside} 实际区=${insideActual} ` +
                        `命中的窗口=0x${Number(hit).toString(16)}(类名=${cls}) ` +
                        `本窗口=0x${Number(hwnd).toString(16)} ` +
                        `窗口实际位置=(${actual.left},${actual.top})-(${actual.right},${actual.bottom}) ` +
                        `目标位置=(${x},${y})-(${x + w},${y + h})`)
                }
            } catch { /* 诊断失败不影响主流程 */ }
        }
        const now = Date.now()
        if (now - lastSyncLogAt >= 5000) {
            lastSyncLogAt = now
            logger.info('DROP',
                `透明窗口对齐：x=${x} y=${y} ${w}x${h} | ` +
                `内容区原点=(${bounds.x},${bounds.y}) 上传区CSS=(${dropRect.left},${dropRect.top}) ` +
                `${dropRect.width}x${dropRect.height} scale=${scale} front=${foreground} ` +
                `inside=${inside} 鼠标=(${cursor.x},${cursor.y}) 实际位置=(${actual.left},${actual.top})-(${actual.right},${actual.bottom})`)
        }
    } catch (err) {
        lastError = err.message
    }
}

/** 页面报告上传区相对内容区的位置与尺寸 */
function onDropRect(event, rect) {
    if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return
    // 上传区随设置弹窗关闭而不可见时宽高为 0，同步收起透明窗口
    dropRect = rect.width > 0 && rect.height > 0
        ? {left: rect.left, top: rect.top, width: rect.width, height: rect.height}
        : null
    sync()
}

/**
 * 启动原生接收窗口。仅 Windows 生效；任何原生调用失败都降级为原前端拖放路径。
 * @param {{onFiles: Function, onOpenDialog: Function}} callbacks 文件路径与点击回调
 * @returns {boolean} 是否成功启用
 */
function start(callbacks = {}) {
    if (started || process.platform !== 'win32') return active
    started = true
    handlers = callbacks
    try {
        const koffi = require('koffi')
        const user32 = koffi.load('user32.dll')
        const kernel32 = koffi.load('kernel32.dll')
        const shell32 = koffi.load('shell32.dll')
        const ole32 = koffi.load('ole32.dll')

        // 第一个参数必须是 uintptr 而不是 void *：koffi 回调里 void * 会传成
        // object 指针，而 DefWindowProcW 等 API 的 hwnd 参数是 uintptr(number)，
        // 把 object 传进去会抛 "Unexpected void * value, expected number"，导致
        // 每条消息都处理失败、原生拖放路径整体不可用。hwnd 全程按数值传递。
        const WndProcType = koffi.proto('uintptr WndProc(uintptr hwnd, uint32 msg, uintptr wParam, uintptr lParam)')
        const POINT = koffi.struct('MWFHDropPoint', {x: 'int32', y: 'int32'})
        const RECT = koffi.struct('MWFHDropRect', {
            left: 'int32',
            top: 'int32',
            right: 'int32',
            bottom: 'int32'
        })
        const MSG = koffi.struct('MWFHDropMsg', {
            hwnd: 'uintptr',
            message: 'uint32',
            wParam: 'uintptr',
            lParam: 'uintptr',
            time: 'uint32',
            pt: POINT,
            lResult: 'uintptr'
        })
        const WNDCLASSEXW = koffi.struct('MWFHDropClass', {
            cbSize: 'uint32',
            style: 'uint32',
            lpfnWndProc: 'void*',
            cbClsExtra: 'int32',
            cbWndExtra: 'int32',
            hInstance: 'uintptr',
            hIcon: 'uintptr',
            hCursor: 'uintptr',
            hbrBackground: 'uintptr',
            lpszMenuName: 'void*',
            lpszClassName: 'void*',
            hIconSm: 'uintptr'
        })

        api = {
            DefWindowProcW: user32.func('uintptr DefWindowProcW(uintptr hwnd, uint32 msg, uintptr wParam, uintptr lParam)'),
            RegisterClassExW: user32.func('uint16 RegisterClassExW(const MWFHDropClass *lpwcx)'),
            CreateWindowExW: user32.func('uintptr CreateWindowExW(uint32 exStyle, void *className, void *windowName, uint32 style, int32 x, int32 y, int32 w, int32 h, uintptr parent, uintptr menu, uintptr instance, uintptr param)'),
            PeekMessageW: user32.func('bool PeekMessageW(_Inout_ MWFHDropMsg *msg, uintptr hwnd, uint32 min, uint32 max, uint32 remove)'),
            TranslateMessage: user32.func('bool TranslateMessage(const MWFHDropMsg *msg)'),
            DispatchMessageW: user32.func('uintptr DispatchMessageW(const MWFHDropMsg *msg)'),
            ChangeWindowMessageFilterEx: user32.func('bool ChangeWindowMessageFilterEx(uintptr hwnd, uint32 msg, uint32 action, uintptr param)'),
            ChangeWindowMessageFilter: user32.func('bool ChangeWindowMessageFilter(uint32 msg, uint32 action)'),
            SetLayeredWindowAttributes: user32.func('bool SetLayeredWindowAttributes(uintptr hwnd, uint32 key, uint8 alpha, uint32 flags)'),
            SetWindowPos: user32.func('bool SetWindowPos(uintptr hwnd, uintptr after, int32 x, int32 y, int32 cx, int32 cy, uint32 flags)'),
            GetForegroundWindow: user32.func('uintptr GetForegroundWindow()'),
            GetCursorPos: user32.func('bool GetCursorPos(_Out_ MWFHDropPoint *pt)'),
            WindowFromPoint: user32.func('uintptr WindowFromPoint(MWFHDropPoint pt)'),
            GetClassNameW: user32.func('int32 GetClassNameW(uintptr hwnd, void *buffer, int32 maxCount)'),
            GetWindowRect: user32.func('bool GetWindowRect(uintptr hwnd, _Out_ MWFHDropRect *rect)'),
            ShowWindow: user32.func('bool ShowWindow(uintptr hwnd, int32 cmd)'),
            DestroyWindow: user32.func('bool DestroyWindow(uintptr hwnd)'),
            UnregisterClassW: user32.func('bool UnregisterClassW(void *className, uintptr instance)'),
            DragQueryFileW: shell32.func('uint32 DragQueryFileW(uintptr hDrop, uint32 index, void *buffer, uint32 cch)'),
            DragFinish: shell32.func('void DragFinish(uintptr hDrop)'),
            DragAcceptFiles: shell32.func('void DragAcceptFiles(uintptr hwnd, bool accept)'),
            // DragAcceptFiles 内部走 RegisterDragDrop，要求调用线程处于 STA。
            // Node/Electron 主线程默认没有 COM 套间，注册会静默失败（窗口不收到
            // WM_DROPFILES）。这里显式把本线程初始化为 STA，S_FALSE 表示已被初始化。
            OleInitialize: ole32.func('int32 OleInitialize(void *reserved)'),
            OleUninitialize: ole32.func('void OleUninitialize()'),
            GetLastError: kernel32.func('uint32 GetLastError()'),
            msgBuf: {hwnd: 0, message: 0, wParam: 0, lParam: 0, time: 0, pt: {x: 0, y: 0}, lResult: 0}
        }

        const hInstance = kernel32.func('uintptr GetModuleHandleW(void *name)')(null)
        const className = wide(CLASS_NAME.slice(0, -1))
        wndProcPtr = koffi.register(wndProc, koffi.pointer(WndProcType))
        const wc = {
            cbSize: 80,
            style: 0,
            lpfnWndProc: wndProcPtr,
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance,
            hIcon: 0,
            hCursor: 0,
            hbrBackground: 0,
            lpszMenuName: null,
            lpszClassName: className,
            hIconSm: 0
        }
        // DragAcceptFiles -> RegisterDragDrop 要求 STA。Electron 主线程的 COM
        // 套间未初始化时注册会失败，窗口永远收不到 WM_DROPFILES。这里显式初始化；
        // 返回 S_OK 表示本次初始化成功，S_FALSE 表示线程已是 STA（同样可用）。
        // 其他值（如 RPC_E_CHANGED_MODE=0x80010106，线程已是 MTA）记录诊断但不中断，
        // 仍尝试注册，避免把本来可用的场景直接禁用。
        const oleHr = api.OleInitialize(null) >>> 0
        oleInitedByUs = oleHr === S_OK
        const oleOk = oleHr === S_OK || oleHr === S_FALSE

        const atom = api.RegisterClassExW(wc)
        if (!atom) {
            const err = api.GetLastError ? api.GetLastError() : 0
            if (err !== ERROR_CLASS_ALREADY_EXISTS) throw new Error(`RegisterClassExW 失败 errno=${err}`)
            // 同类名已注册时直接用类名建窗，不因重建中断拖放能力
        }

        // 去掉 WS_EX_NOACTIVATE：带该样式的窗口在 OLE 拖放命中测试里会被跳过，
        // 鼠标拖文件经过上传区时不会把它当成放置目标。
        hwnd = api.CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_ACCEPTFILES,
            className, null,
            WS_POPUP,
            0, 0, 1, 1,
            0, 0, hInstance, 0
        )
        if (!hwnd) throw new Error('CreateWindowExW 失败')

        // DragAcceptFiles 必须在窗口首次显示前调用。透明方式用 LWA_ALPHA + 小
        // 而非零的 alpha：分层窗口里颜色键色/alpha=0 的像素会让鼠标消息穿透，
        // 而窗口本身不绘制任何内容，用颜色键透明会导致整块区域 hit-test 失效。
        // alpha=2（约 0.8%）肉眼不可见，但保留鼠标命中。
        api.DragAcceptFiles(hwnd, true)
        const layered = api.SetLayeredWindowAttributes(hwnd, 0, 2, LWA_ALPHA)
        const allowDrop = api.ChangeWindowMessageFilterEx(hwnd, WM_DROPFILES, MSGFLT_ALLOW, 0)
        const allowCopy = api.ChangeWindowMessageFilterEx(hwnd, WM_COPYGLOBALDATA, MSGFLT_ALLOW, 0)
        const allowCopyData = api.ChangeWindowMessageFilterEx(hwnd, WM_COPYDATA, MSGFLT_ALLOW, 0)
        api.ChangeWindowMessageFilter(WM_DROPFILES, MSGFLT_ALLOW)
        api.ChangeWindowMessageFilter(WM_COPYGLOBALDATA, MSGFLT_ALLOW)
        api.ChangeWindowMessageFilter(WM_COPYDATA, MSGFLT_ALLOW)
        // 从未显示过的窗口在部分会话（尤其云桌面/RDP）里 SetWindowPos 会静默
        // 失败，16:57 包证实窗口停在创建时的 1x1@原点。创建后立即以不激活方式
        // 显示，后续 SetWindowPos 才有稳定的生效基础。
        api.ShowWindow(hwnd, SW_SHOWNOACTIVATE)

        ipcMain.on('drop-rect', onDropRect)
        pumpTimer = setInterval(pump, 25)
        syncTimer = setInterval(sync, 120)
        active = true
        logger.info('DROP',
            `Windows 原生透明拖放接收窗口已启用 hwnd=${hwnd} layered=${layered} ` +
            `ole=0x${oleHr.toString(16)}(sta=${oleOk}) filter=${allowDrop}/${allowCopy}/${allowCopyData}`)
        return true
    } catch (err) {
        lastError = err.message
        logger.warn('DROP', '原生拖放接收窗口不可用，继续使用前端标准拖放：' + err.message)
        active = false
        return false
    }
}

/** 停止接收并释放原生资源，退出流程调用 */
function stop() {
    if (!started) return
    started = false
    active = false
    if (pumpTimer) clearInterval(pumpTimer)
    if (syncTimer) clearInterval(syncTimer)
    pumpTimer = null
    syncTimer = null
    ipcMain.removeListener('drop-rect', onDropRect)
    try {
        if (hwnd && api) {
            api.DragAcceptFiles(hwnd, false)
            api.DestroyWindow(hwnd)
        }
        if (api && typeof api.UnregisterClassW === 'function') {
            api.UnregisterClassW(wide(CLASS_NAME.slice(0, -1)), 0)
        }
        const koffi = require('koffi')
        if (wndProcPtr) koffi.unregister(wndProcPtr)
        if (oleInitedByUs && api && typeof api.OleUninitialize === 'function') api.OleUninitialize()
    } catch { /* 退出期资源释放失败不影响主流程 */ }
    hwnd = 0
    wndProcPtr = null
    api = null
    dropRect = null
    oleInitedByUs = false
}

/** 原生接收窗口是否成功启用 */
function available() {
    return active
}

/** 最近一次原生调用失败原因，供诊断日志读取 */
function lastDiag() {
    return lastError
}

module.exports = {start, stop, available, lastDiag}
