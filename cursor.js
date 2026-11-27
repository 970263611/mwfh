'use strict'

/**
 * 跨平台鼠标光标显隐模块（koffi FFI，无 C++ 原生编译产物）
 *
 * 核心行为：被控端本地鼠标静止时隐藏光标，本地鼠标一动立即显示。
 * 远端注入的鼠标移动不会更新系统"最后用户输入时间"，因此不会被误判为本地活动，
 * 被控时光标仍可保持隐藏；本地用户随时动一下鼠标即可看见光标并接管。
 *
 * 三端实现：
 *   Windows — user32.dll  SetSystemCursor 全局透明光标 + GetLastInputInfo 判断本地活动
 *   macOS   — CoreGraphics CGDisplayHideCursor/ShowCursor
 *              + CGEventSourceSecondsSinceLastEventType(HID 状态) 判断本地活动
 *   Linux   — X11 XFixesHideCursor/ShowCursor（无 XFixes 回退透明光标）
 *              + XScreenSaverQueryInfo().idle 判断本地活动
 *
 * 对外 API：
 *   hide() / show() / isHidden() / getError()
 *   startAutoHide() / stopAutoHide() / isAutoHiding() —— 被控模式动态显隐
 *
 * Windows 关键点：SetSystemCursor 会销毁传入的句柄，原光标必须先复制出独立句柄；
 * CopyImage 的 LR_COPYRETURNORG(4) 只返回系统共享句柄，替换后失效，必须传 0。
 * show() 额外调用 SystemParametersInfo(SPI_SETCURSORS) 从注册表方案整体重载，
 * 保证任何时刻本地一动鼠标，光标必定恢复，不依赖进程内备份句柄。
 */

const logger = require('./logger')

let koffi = null          // koffi 懒加载
let backend = null        // 当前平台后端 { hide, show, idleMs }
let hidden = false        // 光标是否已被本模块隐藏
let initError = null      // 初始化错误（库缺失等）
let opError = null        // 最近一次 hide/show 的操作错误
let autoTimer = null      // 动态显隐轮询定时器
let injectSuppressUntil = 0 // 注入抑制窗口截止时刻（窗口内不信任系统空闲时间）

const POLL_MS = 200       // 检测周期 200ms
const ACTIVE_MS = 800     // 800ms 内有本地物理输入视为"正在活动"
const IDLE_HIDE_MS = 3000 // 静止超过 3 秒自动隐藏
const INJECT_WINDOW_MS = 600 // 注入停止后继续抑制的时长

/** 创建 Windows 后端：SetSystemCursor 全局隐藏 + GetLastInputInfo 判断本地活动 */
function createWinBackend() {
    const user32 = koffi.load('user32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    const CreateCursor = user32.func(
        'void* CreateCursor(void* hInst, int xHotSpot, int yHotSpot, int nWidth, int nHeight, void* pvANDPlane, void* pvXORPlane)'
    )
    const LoadCursorW = user32.func('void* LoadCursorW(void* hInstance, uintptr_t lpCursorName)')
    const CopyImage = user32.func('void* CopyImage(void* hImage, uint32_t uType, int cx, int cy, uint32_t fuFlags)')
    const SetSystemCursor = user32.func('bool SetSystemCursor(void* hcur, uint32_t id)')
    const SystemParametersInfoW = user32.func(
        'bool SystemParametersInfoW(uint32 uiAction, uint32 uiParam, void* pvParam, uint32 fuWinIni)'
    )
    // 结构体必须先注册：koffi 在 func() 声明阶段就解析类型名，
    // 若 LASTINPUTINFO 尚未注册会抛 "Unknown or invalid type name"，
    // 导致整个 Windows 后端初始化失败，表现为 hide/show 全部无效。
    koffi.struct('LASTINPUTINFO', {cbSize: 'uint32', dwTime: 'uint32'})
    const GetLastInputInfo = user32.func('bool GetLastInputInfo(LASTINPUTINFO* plii)')
    const GetTickCount = kernel32.func('uint32 GetTickCount()')

    // SPI_SETCURSORS=0x0057：从 HKCU\Control Panel\Cursors 方案整体重载系统光标
    const SPI_SETCURSORS = 0x0057
    const SPIF_UPDATEINIFILE = 0x01
    const SPIF_SENDCHANGE = 0x02

    // 覆盖全部系统光标形态，避免输入框(IBeam)、等待(Wait)、边缘缩放等场景露出箭头
    const cursorIds = [
        32512, 32513, 32514, 32515, 32516,
        32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650
    ]
    // 1x1 单色位图：AND=0 / XOR=0 => 屏幕像素原样保留，真正不可见；
    // AND=0xff/XOR=0 是 1x1 黑点，浅色背景上会露出来。每行按 DWORD 对齐共 4 字节。
    const andPlane = new Uint8Array([0, 0, 0, 0])
    const xorPlane = new Uint8Array([0, 0, 0, 0])
    let saved = []
    let winError = null

    return {
        hide: () => {
            if (saved.length) return true
            winError = null
            let ok = false
            for (const id of cursorIds) {
                const origin = LoadCursorW(null, id)
                if (!origin) continue
                // fuFlags=0 让系统复制出独立句柄。LR_COPYRETURNORG(4) 返回系统共享句柄，
                // SetSystemCursor 替换后该句柄失效，恢复时传回去会失败，指针永久透明。
                const backup = CopyImage(origin, 2, 0, 0, 0)
                const blank = CreateCursor(null, 0, 0, 1, 1, andPlane, xorPlane)
                if (!backup || !blank) continue
                if (SetSystemCursor(blank, id)) {
                    saved.push({id, backup})
                    ok = true
                }
            }
            if (!ok) winError = '系统光标替换失败：未取得任何可恢复的原始光标'
            opError = winError
            return ok
        },
        show: () => {
            let ok = true
            for (const {id, backup} of saved) {
                if (!SetSystemCursor(backup, id)) ok = false
            }
            const count = saved.length
            saved = []
            // 从注册表方案整体重载，兜底备份句柄失效或跨进程残留的透明状态。
            const reloaded = SystemParametersInfoW(
                SPI_SETCURSORS, 0, null, SPIF_UPDATEINIFILE | SPIF_SENDCHANGE
            )
            if (!reloaded) ok = false
            winError = ok ? null : `系统光标恢复失败：${count} 个备份句柄失效或方案重载失败`
            opError = winError
            return ok
        },
        /**
         * 自上次本地物理输入（鼠标/键盘）以来的毫秒数。
         * GetLastInputInfo 只统计真实用户输入，SetCursorPos 注入不会更新它，
         * 因此能可靠区分"本地用户动鼠标"与"远端控制端动鼠标"。
         */
        idleMs: () => {
            // LASTINPUTINFO = 两个 DWORD：cbSize + dwTime，共 8 字节。
            // 必须传真实内存缓冲区：koffi 对结构体指针参数拒绝普通 JS 对象
            // （"Unexpected Object value, expected pointer"），会抛错被 effectiveIdleMs
            // 吞掉并返回 0，导致动态显隐误判为本地活动、光标永远不隐藏。
            const info = Buffer.alloc(8)
            info.writeUInt32LE(8, 0)   // cbSize = sizeof(LASTINPUTINFO)
            if (!GetLastInputInfo(info)) return 0
            const dwTime = info.readUInt32LE(4)
            // GetTickCount 与 dwTime 都是 32 位毫秒，差值用无符号处理回绕
            return (GetTickCount() - dwTime) >>> 0
        },
        getError: () => winError
    }
}

/** 创建 macOS 后端：CGDisplayHideCursor/ShowCursor + HID 空闲时间 */
function createMacBackend() {
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    const CGMainDisplayID = cg.func('uint32_t CGMainDisplayID()')
    const CGGetOnlineDisplayList = cg.func(
        'int CGGetOnlineDisplayList(uint32_t maxDisplays, uint32_t* onlineDisplays, uint32_t* displayCount)'
    )
    const CGDisplayHideCursor = cg.func('void CGDisplayHideCursor(uint32_t display)')
    const CGDisplayShowCursor = cg.func('void CGDisplayShowCursor(uint32_t display)')
    const CGEventSourceSecondsSinceLastEventType = cg.func(
        'double CGEventSourceSecondsSinceLastEventType(int sourceState, uint32_t eventType)'
    )
    // kCGEventSourceStateHIDSystemState=1，kCGAnyInputEventType=0x7fffffff：只看物理 HID 输入
    const kHIDSystemState = 1
    const kAnyInputEventType = 0x7fffffff

    function listDisplays() {
        const ids = new Uint32Array(16)
        const count = new Uint32Array(1)
        const err = CGGetOnlineDisplayList(16, ids, count)
        if (err === 0 && count[0] > 0) return Array.from(ids).slice(0, count[0])
        return [CGMainDisplayID()]
    }

    return {
        hide: () => {
            for (const d of listDisplays()) CGDisplayHideCursor(d)
            return true
        },
        show: () => {
            for (const d of listDisplays()) CGDisplayShowCursor(d)
            return true
        },
        idleMs: () => Math.max(0, CGEventSourceSecondsSinceLastEventType(
            kHIDSystemState, kAnyInputEventType
        ) * 1000)
    }
}

/** 创建 Linux/X11 后端：优先 XFixes + XScreenSaver 空闲时间，缺失时回退透明光标 */
function createLinuxBackend() {
    const x11 = koffi.load('libX11.so.6')
    const XOpenDisplay = x11.func('void* XOpenDisplay(char* name)')
    const XDefaultRootWindow = x11.func('uintptr_t XDefaultRootWindow(void* display)')
    const XFlush = x11.func('int XFlush(void* display)')

    const display = XOpenDisplay(null)
    if (!display) throw new Error('无法打开 X11 显示（检查 DISPLAY 或 Wayland 会话）')
    const root = XDefaultRootWindow(display)

    // 空闲时间：XScreenSaverQueryInfo().idle 是用户输入空闲毫秒，注入移动不更新
    let idleMs = () => 0
    try {
        const xss = koffi.load('libXss.so.1')
        koffi.struct('XScreenSaverInfo', {
            display: 'void*',
            window: 'uintptr_t',
            state: 'int',
            idle: 'uintptr_t',
            event_mask: 'uintptr_t',
            event_type: 'int'
        })
        const XScreenSaverQueryInfo = xss.func(
            'int XScreenSaverQueryInfo(void* display, uintptr_t window, XScreenSaverInfo* info)'
        )
        idleMs = () => {
            const info = {}
            if (XScreenSaverQueryInfo(display, root, info) === 0) return 0
            return Number(info.idle || 0)
        }
    } catch (e) {
        // libXss 缺失时退化：idleMs 返回 0，光标保持显示，不会卡在隐藏态
    }

    // 方案 A：XFixes 扩展，隐藏/显示语义明确
    try {
        const xfixes = koffi.load('libXfixes.so.3')
        const XFixesHideCursor = xfixes.func('void XFixesHideCursor(void* display, uintptr_t window)')
        const XFixesShowCursor = xfixes.func('void XFixesShowCursor(void* display, uintptr_t window)')
        return {
            hide: () => { XFixesHideCursor(display, root); XFlush(display); return true },
            show: () => { XFixesShowCursor(display, root); XFlush(display); return true },
            idleMs
        }
    } catch (e) {
        // 方案 B：1x1 全 0 位图做透明光标，覆盖 root window
    }

    const XCreateBitmapFromData = x11.func(
        'uintptr_t XCreateBitmapFromData(void* display, uintptr_t drawable, char* data, unsigned int width, unsigned int height)'
    )
    const XCreatePixmapCursor = x11.func(
        'uintptr_t XCreatePixmapCursor(void* display, uintptr_t source, uintptr_t mask, void* foreground, void* background, unsigned int x, unsigned int y)'
    )
    const XDefineCursor = x11.func('int XDefineCursor(void* display, uintptr_t window, uintptr_t cursor)')
    const XUndefineCursor = x11.func('int XUndefineCursor(void* display, uintptr_t window)')

    const blankPixels = new Uint8Array(1)
    const bitmap = XCreateBitmapFromData(display, root, blankPixels, 1, 1)
    const blankCursor = XCreatePixmapCursor(display, bitmap, bitmap, null, null, 0, 0)

    return {
        hide: () => { XDefineCursor(display, root, blankCursor); XFlush(display); return true },
        show: () => { XUndefineCursor(display, root); XFlush(display); return true },
        idleMs
    }
}

/** 懒加载后端：首次调用时按平台初始化，失败不抛错、记录到 initError */
function ensureBackend() {
    if (backend) return backend
    try {
        if (!koffi) koffi = require('koffi')
        switch (process.platform) {
            case 'win32': backend = createWinBackend(); break
            case 'darwin': backend = createMacBackend(); break
            case 'linux': backend = createLinuxBackend(); break
            default: throw new Error('不支持的平台：' + process.platform)
        }
    } catch (err) {
        initError = err.message
        backend = null
        logger.error('CURSOR', '原生后端初始化失败', err)
    }
    return backend
}

/** 隐藏光标（幂等）；成功 true，失败 false */
function hide() {
    const b = ensureBackend()
    if (!b) return false
    if (hidden) return true
    opError = null
    if (!b.hide()) return false
    hidden = true
    return true
}

/** 显示/恢复光标（幂等）；成功 true，失败 false */
function show() {
    const b = ensureBackend()
    if (!b) return false
    if (!hidden) return true
    opError = null
    const ok = b.show()
    // saved 句柄已在后端释放，无论部分恢复是否成功都必须清状态，
    // 否则后续 hide() 会被 hidden=true 挡住，光标卡在异常态。
    hidden = false
    return ok
}

/**
 * 远端键鼠注入前调用：开启抑制窗口，并在被控模式下强制隐藏光标。
 *
 * Windows 的 mouse_event/keybd_event、macOS 的 CGEventPost(HID)、Linux 的 XTest
 * 都会刷新系统"最后输入时间"。注入期间 idleMs 完全不可信，不能用来判断本地活动：
 * 一旦进入被控瞬间本地刚动过鼠标（idle 很小），旧逻辑会把这个小值冻结成基准，
 * 整个注入期间都判定为"本地活动"，光标永远不隐藏 —— 这正是
 * "Windows 控制 Mac 时指针一直可见"的根因。
 *
 * 正确语义：注入活跃期＝远端正在控制＝强制隐藏；注入停止 600ms 后恢复真实
 * idle 检测，本地用户物理动鼠标即可显示并接管。
 */
function noteInjectedInput() {
    const b = ensureBackend()
    if (!b || typeof b.idleMs !== 'function') return
    injectSuppressUntil = Date.now() + INJECT_WINDOW_MS
    // 被控模式下，只要有远端注入就立刻隐藏（hide 幂等，高频调用无额外开销）
    if (autoTimer && !hidden) hide()
}

/** 取对动态显隐可见的空闲时长：注入活跃期返回静止态，避免注入刷新时间戳冒出光标 */
function effectiveIdleMs(b) {
    if (!b || typeof b.idleMs !== 'function') return 0
    // 注入窗口内系统时间戳已被注入刷新，直接返回静止态，保证保持隐藏
    if (Date.now() < injectSuppressUntil) return IDLE_HIDE_MS
    // 窗口外读真实空闲时间：注入前采样的 injectIdleFloor 已过期，不能再钳制，
    // 否则本地物理移动后 idleMs 归零仍被旧基准抬高，光标无法显示、无法接管。
    let ms = 0
    try { ms = b.idleMs() } catch (e) { return 0 }
    return ms
}

/**
 * 启动被控模式的动态显隐：本地物理鼠标静止超过 3 秒隐藏，一动立即显示。
 * 远端注入会先经 noteInjectedInput 记基准，抑制窗口内不会冒出光标。
 */
function startAutoHide() {
    if (autoTimer) return true
    const b = ensureBackend()
    if (!b) return false
    // 进入被控时若本地鼠标正在活动则先不隐藏，等静止后自然隐藏，避免闪烁
    const idle = typeof b.idleMs === 'function' ? effectiveIdleMs(b) : IDLE_HIDE_MS
    if (idle >= ACTIVE_MS) hide()
    autoTimer = setInterval(() => {
        try {
            const ms = effectiveIdleMs(b)
            if (ms < ACTIVE_MS) {
                if (hidden) show()           // 本地一动鼠标 → 立即显示
            } else if (ms >= IDLE_HIDE_MS) {
                if (!hidden) hide()          // 本地静止超时 → 自动隐藏
            }
        } catch (e) {
            /* 单次检测失败不能中断定时器，下一轮继续 */
        }
    }, POLL_MS)
    return true
}

/** 停止动态显隐并恢复光标；退出被控模式时调用 */
function stopAutoHide() {
    if (autoTimer) {
        clearInterval(autoTimer)
        autoTimer = null
    }
    return show()
}

/** 当前处于被控动态显隐模式 */
function isAutoHiding() {
    return autoTimer !== null
}

/** 当前光标是否被本模块隐藏 */
function isHidden() {
    return hidden
}

/** 获取最近一次初始化或操作错误（null 表示无错误） */
function getError() {
    return initError || opError
}

module.exports = {
    hide, show, isHidden, getError,
    startAutoHide, stopAutoHide, isAutoHiding, noteInjectedInput
}
