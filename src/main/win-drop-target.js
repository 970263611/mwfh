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
 * 对该窗口单独放行 WM_DROPFILES / WM_COPYGLOBALDATA，绕过 UIPI。窗口分层透明、
 * 不激活、不进任务栏，点击也由它接管并复用「选择文件」流程，因此不影响原有
 * 点击上传。非 Windows 或原生初始化失败时整条路径静默禁用，页面继续使用
 * webUtils 的标准拖放实现。
 */

const {ipcMain, screen} = require('electron')

const ctx = require('../core/context')
const logger = require('../core/logger')

// Win32 消息与样式常量
const WM_DROPFILES = 0x0233
const WM_LBUTTONUP = 0x0202
const WM_COPYGLOBALDATA = 0x0049
const MSGFLT_ALLOW = 1
const WS_POPUP = 0x80000000
const WS_EX_ACCEPTFILES = 0x00000010
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_LAYERED = 0x00080000
const WS_EX_NOACTIVATE = 0x08000000
const LWA_ALPHA = 0x00000002
const SWP_NOACTIVATE = 0x0010
const SWP_SHOWWINDOW = 0x0040
const HWND_TOPMOST = 0xFFFFFFFF
const HWND_NOTOPMOST = 0xFFFFFFFE
const SW_HIDE = 0
const PM_REMOVE = 0x0001
const CLASS_NAME = 'MWFHDropTarget\0'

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
function wndProc(target, msg, wParam) {
    if (msg === WM_DROPFILES) {
        const paths = readDropFiles(wParam)
        api.DragFinish(wParam)
        if (paths.length && typeof handlers.onFiles === 'function') {
            try { handlers.onFiles(paths) } catch (err) { logger.error('DROP', '拖放文件派发失败', err) }
        }
        return 0
    }
    if (msg === WM_LBUTTONUP) {
        if (typeof handlers.onOpenDialog === 'function') {
            try { handlers.onOpenDialog() } catch (err) { logger.error('DROP', '透明窗口点击处理失败', err) }
        }
        return 0
    }
    return api.DefWindowProcW(target, msg, wParam, 0)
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
        const after = mainHandle && api.GetForegroundWindow() === mainHandle ? HWND_TOPMOST : HWND_NOTOPMOST
        api.SetWindowPos(hwnd, after, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW)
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

        const WndProcType = koffi.proto('uintptr WndProc(void *hwnd, uint32 msg, uintptr wParam, uintptr lParam)')
        const POINT = koffi.struct('MWFHDropPoint', {x: 'int32', y: 'int32'})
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
            PeekMessageW: user32.func('bool PeekMessageW(MWFHDropMsg *msg, uintptr hwnd, uint32 min, uint32 max, uint32 remove)'),
            TranslateMessage: user32.func('bool TranslateMessage(const MWFHDropMsg *msg)'),
            DispatchMessageW: user32.func('uintptr DispatchMessageW(const MWFHDropMsg *msg)'),
            ChangeWindowMessageFilterEx: user32.func('bool ChangeWindowMessageFilterEx(uintptr hwnd, uint32 msg, uint32 action, uintptr param)'),
            ChangeWindowMessageFilter: user32.func('bool ChangeWindowMessageFilter(uint32 msg, uint32 action)'),
            SetLayeredWindowAttributes: user32.func('bool SetLayeredWindowAttributes(uintptr hwnd, uint32 key, uint8 alpha, uint32 flags)'),
            SetWindowPos: user32.func('bool SetWindowPos(uintptr hwnd, uintptr after, int32 x, int32 y, int32 cx, int32 cy, uint32 flags)'),
            GetForegroundWindow: user32.func('uintptr GetForegroundWindow()'),
            ShowWindow: user32.func('bool ShowWindow(uintptr hwnd, int32 cmd)'),
            DestroyWindow: user32.func('bool DestroyWindow(uintptr hwnd)'),
            UnregisterClassW: user32.func('bool UnregisterClassW(void *className, uintptr instance)'),
            DragQueryFileW: shell32.func('uint32 DragQueryFileW(uintptr hDrop, uint32 index, void *buffer, uint32 cch)'),
            DragFinish: shell32.func('void DragFinish(uintptr hDrop)'),
            DragAcceptFiles: shell32.func('void DragAcceptFiles(uintptr hwnd, bool accept)'),
            msgBuf: {}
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
        const atom = api.RegisterClassExW(wc)
        if (!atom) throw new Error('RegisterClassExW 失败')

        hwnd = api.CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_ACCEPTFILES,
            className, null,
            WS_POPUP,
            0, 0, 1, 1,
            0, 0, hInstance, 0
        )
        if (!hwnd) throw new Error('CreateWindowExW 失败')

        // 分层透明（alpha=1 视觉不可见但保留命中），放行 Explorer 的拖放消息
        api.SetLayeredWindowAttributes(hwnd, 0, 1, LWA_ALPHA)
        api.DragAcceptFiles(hwnd, true)
        api.ChangeWindowMessageFilterEx(hwnd, WM_DROPFILES, MSGFLT_ALLOW, 0)
        api.ChangeWindowMessageFilterEx(hwnd, WM_COPYGLOBALDATA, MSGFLT_ALLOW, 0)
        api.ChangeWindowMessageFilter(WM_DROPFILES, MSGFLT_ALLOW)
        api.ChangeWindowMessageFilter(WM_COPYGLOBALDATA, MSGFLT_ALLOW)

        ipcMain.on('drop-rect', onDropRect)
        // 页面可能先于本模块启动报告过坐标，取回缓存
        pumpTimer = setInterval(pump, 25)
        syncTimer = setInterval(sync, 120)
        active = true
        logger.info('DROP', 'Windows 原生透明拖放接收窗口已启用（提权下绕过 UIPI）', `hwnd=${hwnd}`)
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
    } catch { /* 退出期资源释放失败不影响主流程 */ }
    hwnd = 0
    wndProcPtr = null
    api = null
    dropRect = null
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
