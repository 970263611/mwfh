const koffi = require('koffi')
const logger = require('./logger')

/**
 * 跨平台鼠标光标显隐模块（koffi FFI，无 C++ 编译产物）
 *
 * 三端实现：
 *   Windows — user32.dll  ShowCursor(bool)  引用计数，需成对调用到阈值
 *   macOS   — CoreGraphics CGDisplayHideCursor / CGDisplayShowCursor
 *   Linux   — X11 XFixesHideCursor / XFixesShowCursor（root window）
 *             无 XFixes 时回退 XDefineCursor 透明光标
 *
 * 对外 API：hide() / show() / isHidden() / getError()
 * 幂等：hide/show 内部按 state 去重，避免引用计数被重复扣增导致光标卡死。
 */

let backend = null        // 当前平台后端 { hide, show }
let hidden = false        // 光标是否已被本模块隐藏
let initError = null      // 初始化错误（库缺失等），供日志排查

/** 创建 Windows 后端：ShowCursor 为引用计数，计数 <0 隐藏、>=0 显示 */
function createWinBackend() {
    const user32 = koffi.load('user32.dll')
    const ShowCursor = user32.func('int ShowCursor(bool bShow)')

    // 目标计数：隐藏压到 -1，显示抬回 0；guard 防止极端环境死循环
    function driveTo(target) {
        let count = 0
        let guard = 0
        while ((target < 0 ? count >= 0 : count < 0) && guard++ < 64) {
            count = ShowCursor(target < 0 ? false : true)
        }
        return guard < 64
    }

    return {
        hide: () => driveTo(-1),
        show: () => driveTo(0)
    }
}

/** 创建 macOS 后端：CGDisplayHideCursor/ShowCursor 按屏幕作用 */
function createMacBackend() {
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    const CGMainDisplayID = cg.func('uint32_t CGMainDisplayID()')
    const CGGetOnlineDisplayList = cg.func(
        'int CGGetOnlineDisplayList(uint32_t maxDisplays, uint32_t* onlineDisplays, uint32_t* displayCount)'
    )
    const CGDisplayHideCursor = cg.func('void CGDisplayHideCursor(uint32_t display)')
    const CGDisplayShowCursor = cg.func('void CGDisplayShowCursor(uint32_t display)')

    /** 枚举在线屏幕，失败则退化为仅主屏 */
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
        }
    }
}

/** 创建 Linux/X11 后端：优先 XFixes，缺失时回退透明光标 */
function createLinuxBackend() {
    const x11 = koffi.load('libX11.so.6')
    const XOpenDisplay = x11.func('void* XOpenDisplay(char* name)')
    const XDefaultRootWindow = x11.func('uintptr_t XDefaultRootWindow(void* display)')
    const XFlush = x11.func('int XFlush(void* display)')
    const XCloseDisplay = x11.func('int XCloseDisplay(void* display)')

    const display = XOpenDisplay(null)
    if (!display) throw new Error('无法打开 X11 显示（检查 DISPLAY 或 Wayland 会话）')
    const root = XDefaultRootWindow(display)

    // 方案 A：XFixes 扩展，隐藏/显示语义明确
    try {
        const xfixes = koffi.load('libXfixes.so.3')
        const XFixesHideCursor = xfixes.func('void XFixesHideCursor(void* display, uintptr_t window)')
        const XFixesShowCursor = xfixes.func('void XFixesShowCursor(void* display, uintptr_t window)')
        return {
            hide: () => { XFixesHideCursor(display, root); XFlush(display); return true },
            show: () => { XFixesShowCursor(display, root); XFlush(display); return true }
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

    const blankPixels = new Uint8Array(1)   // 1bit 深度，1x1 全 0 = 全透明
    const bitmap = XCreateBitmapFromData(display, root, blankPixels, 1, 1)
    const blankCursor = XCreatePixmapCursor(display, bitmap, bitmap, null, null, 0, 0)

    return {
        hide: () => { XDefineCursor(display, root, blankCursor); XFlush(display); return true },
        show: () => { XUndefineCursor(display, root); XFlush(display); return true }
    }
}

/** 懒加载后端：首次调用时按平台初始化，失败不抛错、记录到 initError */
function ensureBackend() {
    if (backend) return backend
    try {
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
    if (!hidden) {
        if (!b.hide()) return false
        hidden = true
    }
    return true
}

/** 显示/恢复光标（幂等）；成功 true，失败 false */
function show() {
    const b = ensureBackend()
    if (!b) return false
    if (hidden) {
        if (!b.show()) return false
        hidden = false
    }
    return true
}

/** 当前光标是否被本模块隐藏 */
function isHidden() {
    return hidden
}

/** 获取初始化错误信息（null 表示无错误） */
function getError() {
    return initError
}

module.exports = {hide, show, isHidden, getError}
