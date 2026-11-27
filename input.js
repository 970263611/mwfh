'use strict'

/**
 * 键鼠注入模块（koffi FFI，无 C++ 原生编译产物）
 *
 * 之所以替换 nut.js：
 *   1. nut.js 依赖 libnut 原生 addon，三端打包要带预编译二进制，Electron 42 ABI 易踩坑；
 *   2. 每次 setPosition 都要跨 Promise/微任务边界，高频移动时排队滞后；
 *   3. koffi 直接调系统 API 是同步 syscall，单次 <0.1ms，且项目已依赖 koffi。
 *
 * 三端实现：
 *   Windows — user32.dll  SetCursorPos / mouse_event / keybd_event
 *   macOS   — CoreGraphics CGWarpMouseCursorPosition / CGEventPost
 *   Linux   — libXtst XTestFakeMotionEvent / XTestFakeButtonEvent / XTestFakeKeyEvent
 *
 * 坐标协议：主控端发送 0..65535 量化整数（qx/qy），被控端线性映射到本地物理像素。
 * 全链路只有一次浮点乘法，量化误差在 1920 宽下约 0.029px，远小于 1px。
 *
 * 坐标系坑：Electron 的 screen.size 是 DIP（逻辑像素），而 Windows 的 SetCursorPos
 * 在 DPI-aware 进程里用物理像素。125%/150% 缩放下若直接用 DIP，鼠标会按比例偏移到
 * 左上角。Windows 后端因此提供 screenSize()（GetSystemMetrics 取物理像素），
 * InputPlayer 优先使用；macOS 的 CGWarpMouseCursorPosition 用逻辑点则保持不乘。
 */

const {screen} = require('electron')
const logger = require('./logger')

const QMAX = 65535

// ========== 键盘物理键位映射：浏览器 e.code → {w: Win VK, m: Mac 虚拟键, x: X11 keysym} ==========

const MAC_LETTER = {
    A: 0, S: 1, D: 2, F: 3, H: 4, G: 5, Z: 6, X: 7, C: 8, V: 9,
    B: 11, Q: 12, W: 13, E: 14, R: 15, Y: 16, T: 17, U: 32, I: 34,
    O: 31, P: 35, K: 40, J: 38, L: 37, M: 46, N: 45
}
const MAC_DIGIT = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25]
const MAC_F = [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111]

/** 特殊键显式表；ext 表示 Windows 需要 KEYEVENTF_EXTENDEDKEY */
const SPECIAL_KEYS = {
    Escape: {w: 0x1B, m: 53, x: 0xff1b},
    Backspace: {w: 0x08, m: 51, x: 0xff08},
    Tab: {w: 0x09, m: 48, x: 0xff09},
    Enter: {w: 0x0D, m: 36, x: 0xff0d},
    Space: {w: 0x20, m: 49, x: 0x20},
    Insert: {w: 0x2D, m: 114, x: 0xff63, ext: true},
    Delete: {w: 0x2E, m: 117, x: 0xffff, ext: true},
    Home: {w: 0x24, m: 115, x: 0xff50, ext: true},
    End: {w: 0x23, m: 119, x: 0xff57, ext: true},
    PageUp: {w: 0x21, m: 116, x: 0xff55, ext: true},
    PageDown: {w: 0x22, m: 121, x: 0xff56, ext: true},
    ArrowUp: {w: 0x26, m: 126, x: 0xff52, ext: true},
    ArrowDown: {w: 0x28, m: 125, x: 0xff54, ext: true},
    ArrowLeft: {w: 0x25, m: 123, x: 0xff51, ext: true},
    ArrowRight: {w: 0x27, m: 124, x: 0xff53, ext: true},
    CapsLock: {w: 0x14, m: 57, x: 0xffe5},
    NumLock: {w: 0x90, m: 75, x: 0xff7f},
    ScrollLock: {w: 0x91, m: 107, x: 0xff14},
    PrintScreen: {w: 0x2C, m: 105, x: 0xff61, ext: true},
    Pause: {w: 0x13, m: 113, x: 0xff13},
    ContextMenu: {w: 0x5D, m: 110, x: 0xff67, ext: true},
    Backquote: {w: 0xC0, m: 10, x: 0x60},
    Minus: {w: 0xBD, m: 27, x: 0x2d},
    Equal: {w: 0xBB, m: 24, x: 0x3d},
    BracketLeft: {w: 0xDB, m: 33, x: 0x5b},
    BracketRight: {w: 0xDD, m: 30, x: 0x5d},
    Backslash: {w: 0xDC, m: 42, x: 0x5c},
    Semicolon: {w: 0xBA, m: 41, x: 0x3b},
    Quote: {w: 0xDE, m: 39, x: 0x27},
    Comma: {w: 0xBC, m: 43, x: 0x2c},
    Period: {w: 0xBE, m: 47, x: 0x2e},
    Slash: {w: 0xBF, m: 44, x: 0x2f},
    ControlLeft: {w: 0xA2, m: 59, x: 0xffe3},
    ControlRight: {w: 0xA3, m: 62, x: 0xffe4, ext: true},
    ShiftLeft: {w: 0xA0, m: 56, x: 0xffe1},
    ShiftRight: {w: 0xA1, m: 60, x: 0xffe2, ext: true},
    AltLeft: {w: 0xA4, m: 58, x: 0xffe9},
    AltRight: {w: 0xA5, m: 61, x: 0xffea, ext: true},
    MetaLeft: {w: 0x5B, m: 55, x: 0xffeb, ext: true},
    MetaRight: {w: 0x5C, m: 54, x: 0xffec, ext: true},
    OSLeft: {w: 0x5B, m: 55, x: 0xffeb, ext: true},
    OSRight: {w: 0x5C, m: 54, x: 0xffec, ext: true}
}

/** 由规则生成键码映射，避免几百行手写表 */
function buildKeymap() {
    const map = {...SPECIAL_KEYS}
    for (const [letter, mac] of Object.entries(MAC_LETTER)) {
        const lower = letter.toLowerCase()
        map[`Key${letter}`] = {w: 0x41 + letter.charCodeAt(0) - 65, m: mac, x: lower.charCodeAt(0)}
    }
    for (let n = 0; n <= 9; n++) {
        map[`Digit${n}`] = {w: 0x30 + n, m: MAC_DIGIT[n], x: 0x30 + n}
        map[`Numpad${n}`] = {w: 0x60 + n, m: 82 + n, x: 0xffb0 + n}
    }
    for (let n = 1; n <= 12; n++) {
        map[`F${n}`] = {w: 0x70 + n - 1, m: MAC_F[n - 1], x: 0xffbe + n - 1}
    }
    map.NumpadAdd = {w: 0x6B, m: 69, x: 0xffab}
    map.NumpadSubtract = {w: 0x6D, m: 78, x: 0xffad}
    map.NumpadMultiply = {w: 0x6A, m: 67, x: 0xffaa}
    map.NumpadDivide = {w: 0x6F, m: 75, x: 0xffaf}
    map.NumpadDecimal = {w: 0x6E, m: 65, x: 0xffae}
    map.NumpadEnter = {w: 0x0D, m: 36, x: 0xff0d, ext: true}
    return map
}

const KEYMAP = buildKeymap()

/**
 * 滚轮方向换算（三端共用）。
 * 浏览器 deltaY>0 表示向下滚；三端系统 API 的正值都表示向上滚，故取反。
 * 返回 -3..3 的格数，0 表示忽略微小抖动。
 */
function wheelSteps(dy) {
    const n = Number(dy)
    if (!Number.isFinite(n) || n === 0) return 0
    return Math.max(-3, Math.min(3, -Math.round(n / 40)))
}

// ========== 三端 FFI 后端 ==========

/** Windows：SetCursorPos 同步定位 + mouse_event/keybd_event 同步注入 */
function createWinBackend(koffi) {
    const user32 = koffi.load('user32.dll')
    const SetCursorPos = user32.func('bool SetCursorPos(int x, int y)')
    const mouseEvent = user32.func('void mouse_event(uint32 flags, uint32 dx, uint32 dy, uint32 data, uintptr extra)')
    const keybdEvent = user32.func('void keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)')
    const MapVirtualKeyA = user32.func('uint32 MapVirtualKeyA(uint32 code, uint32 mapType)')
    // SM_CXSCREEN=0 / SM_CYSCREEN=1：返回主屏物理像素，与 SetCursorPos 坐标系一致
    const GetSystemMetrics = user32.func('int GetSystemMetrics(int nIndex)')

    const MOUSEEVENTF_LEFTDOWN = 0x0002
    const MOUSEEVENTF_LEFTUP = 0x0004
    const MOUSEEVENTF_RIGHTDOWN = 0x0008
    const MOUSEEVENTF_RIGHTUP = 0x0010
    const MOUSEEVENTF_MIDDLEDOWN = 0x0020
    const MOUSEEVENTF_MIDDLEUP = 0x0040
    const MOUSEEVENTF_WHEEL = 0x0800
    const KEYEVENTF_KEYUP = 0x0002
    const KEYEVENTF_EXTENDEDKEY = 0x0001

    const BTN_FLAGS = [
        [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP],
        [MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP],
        [MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP]
    ]

    return {
        screenSize: () => ({
            width: Math.max(1, GetSystemMetrics(0)),
            height: Math.max(1, GetSystemMetrics(1))
        }),
        move: (x, y) => SetCursorPos(x, y),
        button: (btn, down) => {
            const pair = BTN_FLAGS[btn] || BTN_FLAGS[0]
            mouseEvent(down ? pair[0] : pair[1], 0, 0, 0, 0)
        },
        wheel: (dy) => {
            const steps = wheelSteps(dy)
            if (steps !== 0) mouseEvent(MOUSEEVENTF_WHEEL, 0, 0, steps * 120 >>> 0, 0)
        },
        key: (code, down) => {
            const k = KEYMAP[code]
            if (!k) return false
            const scan = MapVirtualKeyA(k.w, 0)
            const flags = (k.ext ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP)
            keybdEvent(k.w, scan, flags, 0)
            return true
        }
    }
}

// koffi 的 struct 注册在进程内是全局的，同名重复定义会抛
// "Type 'CGPoint' is already defined"。第二次控制时 destroy() 后 start()
// 重新构造后端，若每次都注册 CGPoint 就会在这里抛错 —— 表现为
// "键鼠注入后端初始化失败"、第二次注入器建不起来、CGPoint 相关报错。
// 用模块级标志保证跨会话只注册一次；已由其它模块注册时直接复用。
let cgPointRegistered = false
function ensureCGPointStruct(koffi) {
    if (cgPointRegistered) return
    try {
        koffi.struct('CGPoint', {x: 'double', y: 'double'})
        cgPointRegistered = true
    } catch (err) {
        if (/already|defined|exists/i.test(err.message)) cgPointRegistered = true
        else throw err
    }
}

/** macOS：CGWarpMouseCursorPosition 定位 + CGEvent 注入按键/滚轮 */
function createMacBackend(koffi) {
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
    ensureCGPointStruct(koffi)

    const warp = cg.func('int CGWarpMouseCursorPosition(CGPoint point)')
    const createMouse = cg.func('void* CGEventCreateMouseEvent(void* source, uint32 type, CGPoint loc, uint32 button)')
    const createKey = cg.func('void* CGEventCreateKeyboardEvent(void* source, uint16 key, bool down)')
    const setField = cg.func('void CGEventSetIntegerValueField(void* event, int field, int64 value)')
    const post = cg.func('void CGEventPost(uint32 tap, void* event)')
    const release = cf.func('void CFRelease(void* obj)')

    const kCGHIDEventTap = 0
    const LEFT_DOWN = 1, LEFT_UP = 2, RIGHT_DOWN = 3, RIGHT_UP = 4
    const SCROLL_WHEEL = 22, OTHER_DOWN = 25, OTHER_UP = 26
    const kCGScrollWheelEventDeltaAxis1 = 9

    // CGEventCreateMouseEvent 的 loc 参数决定按钮/滚轮落在哪个坐标。
    // 不能固定传 {x:0,y:0}（点击钉死左上角），也不能依赖 CGEventCreate(null)
    // 读位置 —— 它取到的是"最近一次鼠标事件"的坐标，没有新事件时会是旧值；
    // 远端连续只发 down/up 而 move 走不可靠通道丢失时，点击就落到旧位置。
    // warp 时同步写入 lastPos，点击/滚轮直接用它，坐标始终对应最近一次 move。
    let lastPos = {x: 0, y: 0}
    let warpFailed = false    // 定位失败状态，避免高频移动刷屏日志

    const postEvent = (event) => {
        post(kCGHIDEventTap, event)
        release(event)
    }

    return {
        move: (x, y) => {
            lastPos = {x, y}
            let rc = -1
            try {
                rc = warp({x, y})
            } catch (err) {
                rc = -1
                if (!warpFailed) {
                    warpFailed = true
                    logger.error('INPUT', 'macOS 光标定位调用异常', err)
                }
            }
            // CGWarpMouseCursorPosition 非 0 表示定位失败（常见原因：无辅助功能权限）。
            // 失败必须记到追踪面板，否则表现为"鼠标不动、点击不生效"却查不到原因；
            // 高频移动时只在状态翻转时记一次，避免刷屏。
            if (rc !== 0 && !warpFailed) {
                warpFailed = true
                logger.error('INPUT', 'macOS 光标定位失败',
                    new Error(`CGWarpMouseCursorPosition 返回 ${rc}（检查辅助功能权限）`))
            } else if (rc === 0) {
                warpFailed = false
            }
            return rc === 0
        },
        button: (btn, down) => {
            let type, button
            if (btn === 2) { type = down ? RIGHT_DOWN : RIGHT_UP; button = 1 }
            else if (btn === 1) { type = down ? OTHER_DOWN : OTHER_UP; button = 2 }
            else { type = down ? LEFT_DOWN : LEFT_UP; button = 0 }
            const ev = createMouse(null, type, lastPos, button)
            if (ev) postEvent(ev)
        },
        wheel: (dy) => {
            const steps = wheelSteps(dy)
            if (steps === 0) return
            const ev = createMouse(null, SCROLL_WHEEL, lastPos, 0)
            if (!ev) return
            setField(ev, kCGScrollWheelEventDeltaAxis1, steps)
            postEvent(ev)
        },
        key: (code, down) => {
            const k = KEYMAP[code]
            if (!k) return false
            const ev = createKey(null, k.m, down)
            if (ev) postEvent(ev)
            return true
        }
    }
}

/** Linux/X11：XTest 直接注入，键码由 keysym 动态换算 */
function createLinuxBackend(koffi) {
    const x11 = koffi.load('libX11.so.6')
    const xtst = koffi.load('libXtst.so.6')
    const XOpenDisplay = x11.func('void* XOpenDisplay(char* name)')
    const XKeysymToKeycode = x11.func('uint8 XKeysymToKeycode(void* display, uintptr_t keysym)')
    const XFlush = x11.func('int XFlush(void* display)')
    const motion = xtst.func('int XTestFakeMotionEvent(void* display, int screen, int x, int y, uintptr_t delay)')
    const fakeButton = xtst.func('int XTestFakeButtonEvent(void* display, uint button, bool press, uintptr_t delay)')
    const fakeKey = xtst.func('int XTestFakeKeyEvent(void* display, uint keycode, bool press, uintptr_t delay)')

    const display = XOpenDisplay(null)
    if (!display) throw new Error('无法打开 X11 显示（检查 DISPLAY 或 Wayland 会话）')

    return {
        move: (x, y) => {
            motion(display, -1, x, y, 0)
            XFlush(display)
            return true
        },
        button: (btn, down) => {
            fakeButton(display, btn === 2 ? 2 : btn === 1 ? 1 : 3, down, 0)
            XFlush(display)
        },
        wheel: (dy) => {
            const steps = wheelSteps(dy)
            if (steps === 0) return
            for (let i = 0; i < Math.abs(steps); i++) {
                fakeButton(display, steps > 0 ? 4 : 5, true, 0)
                fakeButton(display, steps > 0 ? 4 : 5, false, 0)
            }
            XFlush(display)
        },
        key: (code, down) => {
            const k = KEYMAP[code]
            if (!k) return false
            const keycode = XKeysymToKeycode(display, k.x)
            if (!keycode) return false
            fakeKey(display, keycode, down, 0)
            XFlush(display)
            return true
        }
    }
}

function createBackend() {
    const koffi = require('koffi')
    switch (process.platform) {
        case 'win32': return createWinBackend(koffi)
        case 'darwin': return createMacBackend(koffi)
        case 'linux': return createLinuxBackend(koffi)
        default: throw new Error('不支持的平台：' + process.platform)
    }
}

// ========== 事件播放器 ==========

class InputPlayer {
    /** backend 可注入，便于把播放器逻辑与具体 FFI 后端解耦 */
    constructor(injectedBackend = null, injectedScreen = null) {
        this.backend = injectedBackend || createBackend()
        this.display = injectedScreen || screen.getPrimaryDisplay()
        this.#computeScreenSize()

        this.pressedKeys = new Set()
        this.pressedButtons = new Set()
        this.lastSeq = -1
        // 显示器热插拔时单次刷新失败不能让主进程崩溃
        this.screenTimer = setInterval(() => {
            try { this.#refreshScreen() } catch (e) { /* 忽略单次刷新失败 */ }
        }, 1000)
    }

    /**
     * 以注入 API 的真实坐标系计算屏幕尺寸。
     * Windows 后端提供 screenSize()（GetSystemMetrics 物理像素），优先采用；
     * 无该接口时按平台换算：macOS 逻辑点不乘，Linux XTest 乘 scaleFactor。
     */
    #computeScreenSize() {
        let physical = null
        try {
            if (typeof this.backend.screenSize === 'function') physical = this.backend.screenSize()
        } catch (e) { /* 查询失败时回退到 Electron DIP */ }
        if (physical && physical.width > 0 && physical.height > 0) {
            this.screenW = Math.round(physical.width)
            this.screenH = Math.round(physical.height)
            return
        }
        const scale = process.platform === 'darwin' ? 1 : (this.display.scaleFactor || 1)
        this.screenW = Math.max(1, Math.round(this.display.size.width * scale))
        this.screenH = Math.max(1, Math.round(this.display.size.height * scale))
    }

    #refreshScreen() {
        this.display = screen.getPrimaryDisplay()
        this.#computeScreenSize()
    }

    /** 量化整数 → 本地像素；按画面像素边界映射，末像素 clamp 到 screenW-1 */
    #toPixel(qx, qy) {
        const x = Math.max(0, Math.min(QMAX, Math.round(Number(qx) || 0)))
        const y = Math.max(0, Math.min(QMAX, Math.round(Number(qy) || 0)))
        return {
            px: Math.min(this.screenW - 1, Math.round(x * this.screenW / QMAX)),
            py: Math.min(this.screenH - 1, Math.round(y * this.screenH / QMAX))
        }
    }

    #move(qx, qy) {
        if (qx === undefined || qy === undefined) return
        const {px, py} = this.#toPixel(qx, qy)
        try {
            this.backend.move(px, py)
        } catch (err) {
            logger.debug('INPUT', '鼠标位置更新失败', err)
        }
    }

    /** 播放单个事件；仅移动通道事件做 seq 过滤，防止重复/乱序导致位置回退 */
    play(evt) {
        if (!evt || typeof evt !== 'object' || !evt.t) return false
        // 双通道共用主控端递增序号，但两条通道到达顺序不保证一致：
        // move/wheel 走无序不可靠通道，down/up/kd/ku 走可靠有序通道。
        // 高频移动时大量 move 先把 lastSeq 推高，在途的 down/up/kd/ku
        // 就会因序号较小被误判为"过期"而丢弃 —— 表现为刚开始能点击，
        // 之后点击与按键全部失效。
        // 修正：移动事件过期仍丢弃；控制事件即使序号落后也必须执行，
        // 但只允许它推进序号上限，防止后到的旧 move 把光标拉回原位。
        if (typeof evt.s === 'number' && evt.t !== 'releaseAll') {
            if (evt.t === 'move' || evt.t === 'wheel') {
                if (evt.s <= this.lastSeq) return false
                this.lastSeq = evt.s
            } else if (evt.s > this.lastSeq) {
                this.lastSeq = evt.s
            }
        }
        try {
            switch (evt.t) {
                case 'screen':
                    return true
                case 'releaseAll':
                    this.releaseAll()
                    return true
                case 'move':
                    this.#move(evt.qx, evt.qy)
                    break
                case 'down': {
                    this.#move(evt.qx, evt.qy)
                    const btn = Number(evt.b) || 0
                    this.backend.button(btn, true)
                    this.pressedButtons.add(btn)
                    break
                }
                case 'up': {
                    this.#move(evt.qx, evt.qy)
                    const btn = Number(evt.b) || 0
                    this.backend.button(btn, false)
                    this.pressedButtons.delete(btn)
                    break
                }
                case 'wheel':
                    this.backend.wheel(Number(evt.dy) || 0)
                    break
                case 'kd': {
                    if (this.backend.key(evt.c, true)) this.pressedKeys.add(evt.c)
                    break
                }
                case 'ku': {
                    if (this.backend.key(evt.c, false)) this.pressedKeys.delete(evt.c)
                    break
                }
                default:
                    break
            }
            return true
        } catch (err) {
            logger.debug('INPUT', '输入事件执行失败', err)
            return false
        }
    }

    /** 批量播放（保留接口兼容） */
    playBatch(eventArr, delayMs = 0) {
        if (!Array.isArray(eventArr) || eventArr.length === 0) return false
        for (const item of eventArr) this.play(item)
        return true
    }

    releaseAll(extraCodes = []) {
        for (const code of this.pressedKeys) {
            try { this.backend.key(code, false) } catch (e) { /* 忽略释放异常 */ }
        }
        for (const code of extraCodes) {
            try { this.backend.key(code, false) } catch (e) { /* 忽略释放异常 */ }
        }
        for (const btn of this.pressedButtons) {
            try { this.backend.button(btn, false) } catch (e) { /* 忽略释放异常 */ }
        }
        this.pressedKeys.clear()
        this.pressedButtons.clear()
    }

    destroy() {
        try {
            this.releaseAll()
            clearInterval(this.screenTimer)
        } catch (err) {
            logger.debug('INPUT', '释放按键时发生异常', err)
        }
    }
}

// ========== 单例 API ==========

let player = null

/** 启动注入器（提前调用，避免首帧输入丢失） */
function start() {
    if (player) return
    try {
        player = new InputPlayer()
        logger.success('INPUT', '键鼠注入已就绪')
    } catch (err) {
        logger.error('INPUT', '键鼠注入后端初始化失败', err)
    }
}

/** 播放输入事件 */
let lastNoPlayerLog = 0
function playInput(evt) {
    if (!player) {
        // 第二次控制时注入器可能被上一轮 stopInput/restore 的异步收尾清掉，
        // 而 prepareInput 的预热要么没到、要么更早到达被后者覆盖。
        // 收到真实键鼠事件即证明当前处于被控注入期，立即重建注入器，
        // 不再把事件静默丢弃 —— 这正是"第一次能用、第二次完全失效"的根因。
        start()
        if (!player) {
            // 重建失败（FFI 初始化异常）时限流上报，避免每个事件刷屏
            const now = Date.now()
            if (now - lastNoPlayerLog >= 5000) {
                lastNoPlayerLog = now
                logger.warn('INPUT', '收到键鼠事件但注入器未就绪，事件被丢弃')
            }
            return
        }
    }
    player.play(evt)
}

/** 停止注入器 */
function destroy() {
    if (player) {
        player.destroy()
        player = null
        logger.info('INPUT', '键鼠注入已停止')
    }
}

module.exports = {start, playInput, destroy, QMAX, InputPlayer, wheelSteps}
