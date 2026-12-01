'use strict'

/**
 * 键鼠注入模块：把主控端的量化键鼠事件通过系统 API 注入到被控端本机。
 * 三端后端：Windows 用 SendInput，macOS 用 CGWarpMouseCursorPosition + CGEventPost，
 * Linux 用 XTestFake*。坐标从 0..65535 量化整数映射到本地物理像素。
 */

const {screen} = require('electron')
const logger = require('../core/logger')

const QMAX = 65535

// 按键看门狗：超过此毫秒数未抬起就释放所有残留按键
const STUCK_KEY_MS = 8000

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

/** 由规则生成键码映射表，把浏览器 e.code 展开为三端键码 */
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
 * 滚轮方向换算（三端共用的纯函数）。
 * 浏览器 deltaY>0 表示向下滚；三端系统 API 的正值表示向上滚，故取反。
 * @param {number} dy 浏览器滚轮事件的 deltaY
 * @returns {number} -3..3 的格数，0 表示微小抖动被忽略
 */
function wheelSteps(dy) {
    const n = Number(dy)
    if (!Number.isFinite(n) || n === 0) return 0
    return Math.max(-3, Math.min(3, -Math.round(n / 40)))
}

// ========== 三端 FFI 后端 ==========

/**
 * Windows：SendInput 注入。光标位置由独立的 MOVE|ABSOLUTE 事件维护，
 * 按键只发纯 down/up，不携带 MOVE，也不做回拉与延迟。
 * INPUT 结构按偏移写入 Buffer，避免注册 koffi 结构体造成类型冲突。
 */
function createWinBackend(koffi) {
    const user32 = koffi.load('user32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    const SendInput = user32.func('uint32 SendInput(uint32 nInputs, void* pInputs, int cbSize)')
    const keybdEvent = user32.func('void keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)')
    const MapVirtualKeyA = user32.func('uint32 MapVirtualKeyA(uint32 code, uint32 mapType)')
    const GetSystemMetrics = user32.func('int GetSystemMetrics(int nIndex)')
    // 前台锁：进程最小化后失去设置前台窗口的权限，第一次左键只激活目标窗口，
    // 控件收不到点击。用数值句柄而非 void*，保证句柄比较不会因为包装对象而永远不等。
    const WindowFromPoint = user32.func('uintptr WindowFromPoint(uint64 point)')
    const GetAncestor = user32.func('uintptr GetAncestor(uintptr hwnd, uint32 flags)')
    const GetForegroundWindow = user32.func('uintptr GetForegroundWindow()')
    const SetForegroundWindow = user32.func('bool SetForegroundWindow(uintptr hwnd)')
    const GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(uintptr hwnd, void* pid)')
    const AttachThreadInput = user32.func('bool AttachThreadInput(uint32 idAttach, uint32 idAttachTo, bool attach)')
    const GetCurrentThreadId = kernel32.func('uint32 GetCurrentThreadId()')
    const ShowWindow = user32.func('bool ShowWindow(uintptr hwnd, int nCmdShow)')

    // 键码到扫描码的映射在同一会话内固定，缓存 MapVirtualKeyA 结果避免
    // 每次按键都跨 FFI 边界查询一次。
    const scanCache = new Map()

    const INPUT_MOUSE = 0
    const MOUSEEVENTF_MOVE = 0x0001
    const MOUSEEVENTF_ABSOLUTE = 0x8000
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

    const x64 = process.arch === 'x64'
    const INPUT_SIZE = x64 ? 40 : 28
    const UNION_OFF = x64 ? 8 : 4

    // 复用同一个 INPUT 缓冲区：移动事件约 83fps，每次分配 40 字节并逐字段写入
    // 会持续产生短命对象；这里只写一次 type 与 dwExtraInfo，热路径只改四个字段。
    const inputBuf = Buffer.alloc(INPUT_SIZE)
    inputBuf.writeUInt32LE(INPUT_MOUSE, 0)
    // MOUSEINPUT 尾部为 time(4) + dwExtraInfo(指针宽)。
    // x64: time@16、pad@20、dwExtraInfo@24（8 字节）；x86: time@16、dwExtraInfo@20（4 字节）。
    // Buffer.alloc 已全零，这里显式写入使布局意图可读。
    if (x64) inputBuf.writeBigUInt64LE(0n, UNION_OFF + 24)
    else inputBuf.writeUInt32LE(0, UNION_OFF + 20)

    function writeInput(flags, dx, dy, data) {
        inputBuf.writeInt32LE(dx | 0, UNION_OFF)
        inputBuf.writeInt32LE(dy | 0, UNION_OFF + 4)
        inputBuf.writeUInt32LE(data >>> 0, UNION_OFF + 8)
        inputBuf.writeUInt32LE(flags >>> 0, UNION_OFF + 12)
        return inputBuf
    }

    function sendMouse(flags, dx, dy, data) {
        return SendInput(1, writeInput(flags, dx, dy, data), INPUT_SIZE) === 1
    }

    // 一次 SendInput 连续注入多个 INPUT，内核按序处理且不被物理事件插入。
    function sendBatch(entries) {
        const n = entries.length
        if (!n) return true
        const buf = Buffer.alloc(INPUT_SIZE * n)
        for (let i = 0; i < n; i++) {
            const e = entries[i]
            const off = i * INPUT_SIZE
            buf.writeUInt32LE(INPUT_MOUSE, off)
            buf.writeInt32LE(e.dx | 0, off + UNION_OFF)
            buf.writeInt32LE(e.dy | 0, off + UNION_OFF + 4)
            buf.writeUInt32LE(e.data >>> 0, off + UNION_OFF + 8)
            buf.writeUInt32LE(e.flags >>> 0, off + UNION_OFF + 12)
        }
        return SendInput(n, buf, INPUT_SIZE) === n
    }

    // GetSystemMetrics 是同步 FFI 调用；屏幕尺寸在一次会话内基本固定，
    // 每次移动都查两次会让 83fps 的移动路径多出 166 次跨边界调用并拖慢注入。
    let cachedW = 0
    let cachedH = 0
    function metrics() {
        if (!cachedW || !cachedH) {
            cachedW = Math.max(1, GetSystemMetrics(0))
            cachedH = Math.max(1, GetSystemMetrics(1))
        }
        return {w: cachedW, h: cachedH}
    }

    /** 物理像素 → MOUSEEVENTF_ABSOLUTE 的 0..65535 归一化坐标（主屏） */
    function normalize(px, py) {
        const {w, h} = metrics()
        const spanX = Math.max(1, w - 1)
        const spanY = Math.max(1, h - 1)
        return {
            nx: Math.max(0, Math.min(65535, Math.round(px * 65535 / spanX))),
            ny: Math.max(0, Math.min(65535, Math.round(py * 65535 / spanY)))
        }
    }

    // 约两个物理像素对应的量化偏移：不足一像素的瞬移不产生 WM_MOUSEMOVE，
    // Explorer 的 hover 状态不会更新，任务栏与桌面点击会落空。
    let jitterCache = 0
    function jitter() {
        if (!jitterCache) {
            const {w} = metrics()
            jitterCache = Math.max(1, Math.round(65535 / Math.max(1, w - 1)) * 2)
        }
        return jitterCache
    }

    // 按下前把点击位置的顶层窗口置前：Windows 前台锁会让非前台窗口的第一次左键
    // 只用于激活窗口，控件收不到 down/up，表现为首次点击无效、被控端物理点一次后才生效。
    // POINT 是 {int32 x; int32 y}，x64 按值走寄存器，用 uint64 按小端打包。
    // 前台锁放行条件：本进程收到过真实键盘输入，或与目标窗口共享输入队列。
    // 因此先 ShowWindow(SW_RESTORE) 还原最小化窗口，再用 keybd_event 模拟一次 Alt
    // 按下/抬起让系统认为有用户输入，然后 SetForegroundWindow；仍被拒时
    // AttachThreadInput 共享输入队列后重试。
    // 双击两次 down 间隔默认 < 500ms：窗口已在前台时绝不重复置前，否则
    // SetForegroundWindow/AttachThreadInput 会打断内核的双击判定，第二次 down 只算单击。
    const SW_RESTORE = 9
    const VK_MENU = 0x12
    let lastActivateAt = 0
    let lastActivateRoot = 0
    function activateAt(px, py) {
        try {
            const point = BigInt(px | 0) | (BigInt(py | 0) << 32n)
            const hwnd = WindowFromPoint(point)
            if (!hwnd) return false
            const root = GetAncestor(hwnd, 2) // GA_ROOT
            if (!root) return false
            const fg = GetForegroundWindow()
            if (fg && (root === fg || GetAncestor(fg, 2) === root)) return false
            // 同一窗口 600ms 内的重复 down 属于双击，跳过激活。
            const now = Date.now()
            if (now - lastActivateAt < 600 && root === lastActivateRoot) return false
            lastActivateAt = now
            lastActivateRoot = root
            ShowWindow(root, SW_RESTORE)
            // 模拟一次 Alt 完整按下/抬起，触发前台锁的用户输入放行
            keybdEvent(VK_MENU, 0, 0, 0)
            keybdEvent(VK_MENU, 0, KEYEVENTF_KEYUP, 0)
            if (SetForegroundWindow(root)) return true
            const targetTid = GetWindowThreadProcessId(root, null)
            const myTid = GetCurrentThreadId()
            if (!targetTid || targetTid === myTid) return false
            if (!AttachThreadInput(myTid, targetTid, true)) return false
            try {
                return SetForegroundWindow(root)
            } finally {
                AttachThreadInput(myTid, targetTid, false)
            }
        } catch (e) {
            // 激活失败不阻断点击注入，后续事件照常发送
            return false
        }
    }

    return {
        screenSize: () => {
            const {w, h} = metrics()
            return {width: w, height: h}
        },
        move: (x, y) => {
            const {nx, ny} = normalize(x, y)
            return sendMouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, nx, ny, 0)
        },
        // 纯按键事件：光标位置由 move 事件维护，按键不做定位或回拉
        button: (btn, down) => {
            const pair = BTN_FLAGS[btn] || BTN_FLAGS[0]
            const flag = down ? pair[0] : pair[1]
            return sendMouse(flag, 0, 0, 0)
        },
        // 按下：一次调用内完成 hover 抖动、精确定位与按键，内核按序处理。
        clickDown: (btn, px, py) => {
            const pair = BTN_FLAGS[btn] || BTN_FLAGS[0]
            const {nx, ny} = normalize(px, py)
            const j = jitter()
            return sendBatch([
                {flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, dx: Math.min(65535, nx + j), dy: ny, data: 0},
                {flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, dx: nx, dy: ny, data: 0},
                {flags: pair[0], dx: 0, dy: 0, data: 0}
            ])
        },
        activateAt,
        // 抬起：先回按下锚点释放捕获，再定位到抬起点，保持两端指针一致。
        // 右键同样要同步抬起点：托盘/任务栏右键弹出菜单后，光标必须能跟随主控端
        // 移动到菜单项；只回锚点不同步会让指针卡在按下位置，菜单项无法命中。
        clickUp: (btn, ax, ay, ux, uy) => {
            const pair = BTN_FLAGS[btn] || BTN_FLAGS[0]
            const a = normalize(ax, ay)
            const u = normalize(ux, uy)
            const entries = [
                {flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, dx: a.nx, dy: a.ny, data: 0},
                {flags: pair[1], dx: 0, dy: 0, data: 0}
            ]
            if (ux !== ax || uy !== ay) {
                entries.push({flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, dx: u.nx, dy: u.ny, data: 0})
            }
            return sendBatch(entries)
        },
        // 连接建立时释放所有按键，清除内核残留按下态，使首次点击生效。
        resetInputState: () => {
            sendBatch([
                {flags: MOUSEEVENTF_LEFTUP, dx: 0, dy: 0, data: 0},
                {flags: MOUSEEVENTF_RIGHTUP, dx: 0, dy: 0, data: 0},
                {flags: MOUSEEVENTF_MIDDLEUP, dx: 0, dy: 0, data: 0}
            ])
        },
        wheel: (dy) => {
            const steps = wheelSteps(dy)
            // 滚轮用相对事件，dx/dy 必须为 0；带 ABSOLUTE 会把光标甩到左上角。
            if (steps !== 0) sendMouse(MOUSEEVENTF_WHEEL, 0, 0, steps * 120 >>> 0)
        },
        key: (code, down) => {
            const k = KEYMAP[code]
            if (!k) return false
            let scan = scanCache.get(k.w)
            if (scan === undefined) {
                scan = MapVirtualKeyA(k.w, 0)
                scanCache.set(k.w, scan)
            }
            const flags = (k.ext ? KEYEVENTF_EXTENDEDKEY : 0) | (down ? 0 : KEYEVENTF_KEYUP)
            keybdEvent(k.w, scan, flags, 0)
            return true
        }
    }
}

// koffi 的 struct 注册在进程内是全局的，同名重复定义会抛
// "Type 'CGPoint' is already defined"。后端会在每次 start() 时重建，
// 因此用模块级标志保证 CGPoint 跨会话只注册一次；
// 已由其它模块注册时直接复用。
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

    // 最近一次 move 的落点，供按键/滚轮事件使用；复用同一对象避免高频分配
    const lastPos = {x: 0, y: 0}
    let warpFailed = false    // 定位失败状态标志，用于抑制高频移动时的重复日志

    const postEvent = (event) => {
        post(kCGHIDEventTap, event)
        release(event)
    }

    return {
        move: (x, y) => {
            lastPos.x = x
            lastPos.y = y
            let rc = -1
            try {
                rc = warp(lastPos)
            } catch (err) {
                rc = -1
                if (!warpFailed) {
                    warpFailed = true
                    logger.error('INPUT', '苹果系统光标定位调用异常', err)
                }
            }
            // CGWarpMouseCursorPosition 非 0 表示定位失败（常见原因：无辅助功能权限）。
            // 失败写入追踪面板供排查；仅在失败状态翻转时记录一次，
            // 使高频移动中的重复失败不产生刷屏日志。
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
            postEvent(createMouse(null, type, lastPos, button))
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

class RemoteInputReplayer {
    /**
     * 构建播放器并初始化后端与屏幕尺寸。
     * backend / screen 可注入，便于把播放器逻辑与具体 FFI 后端解耦。
     * @param {object|null} injectedBackend 注入的 FFI 后端，缺省时按平台创建
     * @param {object|null} injectedScreen 注入的 Electron Display，缺省时取主显示器
     */
    constructor(injectedBackend = null, injectedScreen = null) {
        this.backend = injectedBackend || createBackend()
        this.display = injectedScreen || screen.getPrimaryDisplay()
        this.#computeScreenSize()

        this.pressedKeys = new Set()
        this.pressedButtons = new Set()
        this.pressedAt = new Map()           // 键/按钮 → 按下时刻，用于看门狗识别残留按下态
        this.buttonAnchor = new Map()        // 按钮 → 按下像素，抬起须回到此点释放 Explorer 捕获
        this.lastSeq = -1
        // 量化坐标到像素的转换结果复用，避免高频移动反复分配对象
        this.pixel = {px: 0, py: 0}
        // 每秒刷新显示器参数并巡检残留按键
        this.screenTimer = setInterval(() => {
            try { this.#refreshScreen() } catch (e) { /* 忽略单次刷新失败 */ }
            try { this.#releaseStuck() } catch (e) { /* 忽略单次释放失败 */ }
        }, 1000)
    }

    /**
     * 以注入 API 所在坐标系计算屏幕像素尺寸，供 #toPixel 做量化到像素的映射。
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
        const next = screen.getPrimaryDisplay()
        if (!next) return
        const prev = this.display
        // 显示参数变化时重算物理像素
        if (prev && prev.id === next.id && prev.scaleFactor === next.scaleFactor &&
            prev.size.width === next.size.width && prev.size.height === next.size.height) return
        this.display = next
        this.#computeScreenSize()
    }

    /**
     * 把主控端的量化坐标映射到本地像素坐标。
     * 输入先 clamp 到 0..QMAX，再按屏幕尺寸线性映射，末像素 clamp 到 screenW-1 / screenH-1。
     * @param {number} qx 横向量化值（0..65535）
     * @param {number} qy 纵向量化值（0..65535）
     * @returns {{px: number, py: number}} 本地物理像素坐标
     */
    #toPixel(qx, qy) {
        const x = Math.max(0, Math.min(QMAX, Math.round(Number(qx) || 0)))
        const y = Math.max(0, Math.min(QMAX, Math.round(Number(qy) || 0)))
        this.pixel.px = Math.min(this.screenW - 1, Math.round(x * this.screenW / QMAX))
        this.pixel.py = Math.min(this.screenH - 1, Math.round(y * this.screenH / QMAX))
        return this.pixel
    }

    #move(qx, qy) {
        if (qx === undefined || qy === undefined) return
        const {px, py} = this.#toPixel(qx, qy)
        try {
            this.backend.move(px, py)
        } catch (err) {
            // 单次定位失败不影响后续事件，跳过即可
        }
    }

    /**
     * 播放单个远端输入事件，按事件类型分派到后端或状态集合。
     * 仅移动通道事件做 seq 过滤，防止重复/乱序导致位置回退。
     * @param {object} evt 事件对象，t 为类型，s 为序号，其余字段按类型携带参数
     * @returns {boolean} 事件是否被接受
     */
    play(evt) {
        if (!evt || typeof evt !== 'object' || !evt.t) return false
        // 双通道共用主控端递增序号，但两条通道到达顺序不保证一致：
        // move/wheel 走无序不可靠通道，down/up/kd/ku 走可靠有序通道。
        // 因此移动事件过期仍丢弃；控制事件即使序号落后也必须执行，
        // 并且只允许它推进序号上限，防止后到的过期 move 把光标拉回原位。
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
                    const btn = Number(evt.b) || 0
                    if (typeof this.backend.clickDown === 'function') {
                        this.#toPixel(evt.qx, evt.qy)
                        const px = this.pixel.px
                        const py = this.pixel.py
                        // 左键按下前先激活目标顶层窗口，避免前台锁让首次点击只激活窗口
                        if (btn === 0 && typeof this.backend.activateAt === 'function') {
                            this.backend.activateAt(px, py)
                        }
                        this.buttonAnchor.set(btn, {px, py})
                        this.backend.clickDown(btn, px, py)
                    } else {
                        this.#move(evt.qx, evt.qy)
                        this.buttonAnchor.set(btn, {px: this.pixel.px, py: this.pixel.py})
                        this.backend.button(btn, true)
                    }
                    this.pressedButtons.add(btn)
                    this.pressedAt.set('b' + btn, Date.now())
                    break
                }
                case 'up': {
                    const btn = Number(evt.b) || 0
                    // 单击时 down/up 必须落在同一坐标释放 Explorer 的 SetCapture，
                    // 释放后再定位到抬起点，使两端指针保持同步。
                    const anchor = this.buttonAnchor.get(btn) || {px: this.pixel.px, py: this.pixel.py}
                    if (typeof this.backend.clickUp === 'function') {
                        let ux = anchor.px
                        let uy = anchor.py
                        if (evt.qx !== undefined && evt.qy !== undefined) {
                            this.#toPixel(evt.qx, evt.qy)
                            ux = this.pixel.px
                            uy = this.pixel.py
                        }
                        this.backend.clickUp(btn, anchor.px, anchor.py, ux, uy)
                    } else {
                        this.backend.move(anchor.px, anchor.py)
                        this.backend.button(btn, false)
                        if (evt.qx !== undefined && evt.qy !== undefined) this.#move(evt.qx, evt.qy)
                    }
                    this.buttonAnchor.delete(btn)
                    this.pressedButtons.delete(btn)
                    this.pressedAt.delete('b' + btn)
                    break
                }
                case 'wheel':
                    this.backend.wheel(Number(evt.dy) || 0)
                    break
                case 'kd': {
                    if (this.backend.key(evt.c, true)) {
                        this.pressedKeys.add(evt.c)
                        this.pressedAt.set('k' + evt.c, Date.now())
                    }
                    break
                }
                case 'ku': {
                    if (this.backend.key(evt.c, false)) {
                        this.pressedKeys.delete(evt.c)
                        this.pressedAt.delete('k' + evt.c)
                    }
                    break
                }
                default:
                    break
            }
            return true
        } catch (err) {
            // 单个事件异常不影响后续事件，直接跳过
            return false
        }
    }

    /**
     * 批量播放输入事件，按顺序逐个调用 play()。
     * @param {Array} eventArr 事件数组
     * @param {number} delayMs 预留参数，当前不参与播放时序
     * @returns {boolean} 数组非空时返回 true，否则 false
     */
    playBatch(eventArr, delayMs = 0) {
        if (!Array.isArray(eventArr) || eventArr.length === 0) return false
        for (const item of eventArr) this.play(item)
        return true
    }

    /**
     * 释放长时间未抬起的按键。up 丢包或通道重建后，系统级按键状态会残留在按下态，
     * Windows 上尤其表现为左键卡死、后续点击全部失效。看门狗按按下时刻兜底释放。
     */
    #releaseStuck() {
        const now = Date.now()
        let stuck = false
        for (const at of this.pressedAt.values()) {
            if (now - at > STUCK_KEY_MS) { stuck = true; break }
        }
        if (stuck) this.releaseAll()
    }

    releaseAll(extraCodes = []) {
        for (const code of this.pressedKeys) {
            try { this.backend.key(code, false) } catch (e) { /* 忽略释放异常 */ }
        }
        for (const code of extraCodes) {
            try { this.backend.key(code, false) } catch (e) { /* 忽略释放异常 */ }
        }
        for (const btn of this.pressedButtons) {
            const anchor = this.buttonAnchor.get(btn)
            try {
                if (anchor) this.backend.move(anchor.px, anchor.py)
                this.backend.button(btn, false)
            } catch (e) { /* 忽略释放异常 */ }
        }
        this.pressedKeys.clear()
        this.pressedButtons.clear()
        this.pressedAt.clear()
        this.buttonAnchor.clear()
    }

    destroy() {
        try {
            this.releaseAll()
            clearInterval(this.screenTimer)
        } catch (err) {
            // 释放阶段的异常不影响注入器销毁
        }
    }
}

// ========== 单例 API ==========

let player = null

/** 启动注入器，创建单例播放器；在接收输入前调用以就绪 FFI 后端。 */
function start() {
    if (player) return
    try {
        player = new RemoteInputReplayer()
        // Windows 启动时释放所有按键，清除内核残留按下态，使首次点击直接生效
        if (typeof player.backend.resetInputState === 'function') {
            try { player.backend.resetInputState() } catch (e) { /* 忽略重置异常 */ }
        }
        logger.success('INPUT', '键鼠注入已就绪')
    } catch (err) {
        logger.error('INPUT', '键鼠控制初始化失败，请检查系统辅助功能权限', err)
    }
}

/** 向单例注入器播放输入事件；注入器未就绪时先尝试启动。 */
let lastNoPlayerLog = 0
function playInput(evt) {
    if (!player) {
        // 收到真实键鼠事件即表明当前处于被控注入期，
        // 若注入器尚未就绪则立即重建，不静默丢弃事件。
        start()
        if (!player) {
            // 重建失败（FFI 初始化异常）时限流上报，使高频事件不产生刷屏日志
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

/** 停止注入器，释放按键并销毁单例播放器。 */
function destroy() {
    if (player) {
        player.destroy()
        player = null
    }
}

module.exports = {start, playInput, destroy, QMAX, RemoteInputReplayer, InputPlayer: RemoteInputReplayer, wheelSteps}
