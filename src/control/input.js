'use strict'

/**
 * 键鼠注入模块：把主控端的量化键鼠事件通过系统 API 注入到被控端本机。
 * Windows 用 SetCursorPos 同步定位 + SendInput 按键，macOS 用 CGWarp + CGEvent，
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
 * Windows：SetCursorPos 同步定位 + SendInput 纯按键。
 * 定位不走输入队列，光标在按键注入前已经落到目标坐标；按键不带坐标，
 * 与 nut.js 的 setPosition + pressButton/releaseButton 行为一致。
 * INPUT 结构按偏移写入 Buffer，避免注册 koffi 结构体造成类型冲突。
 */
function createWinBackend(koffi) {
    const user32 = koffi.load('user32.dll')
    const kernel32 = koffi.load('kernel32.dll')
    const advapi32 = koffi.load('advapi32.dll')
    const SetCursorPos = user32.func('bool SetCursorPos(int x, int y)')
    const SendInput = user32.func('uint32 SendInput(uint32 nInputs, void* pInputs, int cbSize)')
    const keybdEvent = user32.func('void keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)')
    const MapVirtualKeyA = user32.func('uint32 MapVirtualKeyA(uint32 code, uint32 mapType)')
    const GetSystemMetrics = user32.func('int GetSystemMetrics(int nIndex)')
    const GetDoubleClickTime = user32.func('uint32 GetDoubleClickTime()')
    const GetAsyncKeyState = user32.func('short GetAsyncKeyState(int vKey)')

    const scanCache = new Map()

    const INPUT_MOUSE = 0
    const MOUSEEVENTF_WHEEL = 0x0800
    const KEYEVENTF_KEYUP = 0x0002
    const KEYEVENTF_EXTENDEDKEY = 0x0001

    const BTN_FLAGS = [
        [0x0002, 0x0004],
        [0x0020, 0x0040],
        [0x0008, 0x0010]
    ]

    const x64 = process.arch === 'x64'
    const INPUT_SIZE = x64 ? 40 : 28
    const UNION_OFF = x64 ? 8 : 4

    // MOUSEINPUT.time 成为 MSG.time，窗口管理器用它检测双击（Raymond Chen 确认）。
    // 该字段用于回溯时间戳，不用于制造投递延迟；双击判定看两次 DOWN 的 MSG.time 差。
    const GetTickCount = kernel32.func('uint32 GetTickCount()')

    // 注入被拒诊断：SetCursorPos/SendInput 在「前台窗口为提权进程且本进程未提权」
    // 或「输入桌面切换（UAC/锁屏）」时会失败——这与 UIPI 有关，Windows 不允许
    // 低权限进程向高权限前台注入输入。历史上「系统级菜单点不了 / 右键后全卡死」
    // 正是这种拒绝：点击 SendInput 静默失败，日志却显示事件已投递。
    const GetLastError = kernel32.func('uint32 GetLastError()')
    const GetCurrentProcess = kernel32.func('uintptr GetCurrentProcess()')
    const OpenProcess = kernel32.func('uintptr OpenProcess(uint32 access, bool inherit, uint32 pid)')
    const CloseHandle = kernel32.func('bool CloseHandle(uintptr handle)')
    const GetForegroundWindow = user32.func('uintptr GetForegroundWindow()')
    const GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(uintptr hwnd, void* pid)')
    const OpenProcessToken = advapi32.func('bool OpenProcessToken(uintptr proc, uint32 access, void* token)')
    const GetTokenInformation = advapi32.func('bool GetTokenInformation(uintptr token, int infoClass, void* info, uint32 len, void* retLen)')

    const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
    const TOKEN_QUERY = 0x0008
    const TOKEN_INFO_ELEVATION = 20 // TokenElevation，返回 DWORD：1=提权

    // 查询指定句柄令牌的提权状态；失败返回 null（诊断尽力而为）
    function tokenElevated(token) {
        const info = Buffer.alloc(4)
        const ret = Buffer.alloc(4)
        if (!GetTokenInformation(token, TOKEN_INFO_ELEVATION, info, 4, ret)) return null
        return info.readUInt32LE(0) === 1
    }

    /** 本进程是否以管理员运行：被控端不提权时，前台一旦出现提权窗口，注入会被系统整体拦截 */
    function selfElevated() {
        try {
            const tokBuf = Buffer.alloc(x64 ? 8 : 4)
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, tokBuf)) return null
            const token = x64 ? tokBuf.readBigUInt64LE(0) : tokBuf.readUInt32LE(0)
            const r = tokenElevated(token)
            try { CloseHandle(token) } catch (e) { /* 句柄关闭失败不影响 */ }
            return r
        } catch (e) { return null }
    }

    /** 注入失败现场：errno + 前台窗口进程 PID 与提权状态，直接证明是否 UIPI 拦截 */
    function injectDiagnosis(where) {
        // GetLastError 必须在其它 Win32 调用之前读取，否则会被后续调用覆盖
        const errno = GetLastError()
        const parts = [`${where} 失败 errno=${errno}`]
        try {
            const hwnd = GetForegroundWindow()
            if (hwnd) {
                const pidBuf = Buffer.alloc(4)
                GetWindowThreadProcessId(hwnd, pidBuf)
                const pid = pidBuf.readUInt32LE(0)
                let elev = '?'
                const proc = pid ? OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) : null
                if (proc) {
                    const e = tokenElevated(proc)
                    if (e !== null) elev = e ? '提权' : '普通'
                    try { CloseHandle(proc) } catch (e2) { /* 忽略 */ }
                }
                parts.push(`前台 pid=${pid} ${elev}`)
            } else {
                parts.push('前台无窗口')
            }
        } catch (e) { /* 诊断尽力而为 */ }
        return parts.join('，')
    }

    let lastInjectDiag = ''
    function captureDiag(where) {
        try { lastInjectDiag = injectDiagnosis(where) } catch (e) {
            lastInjectDiag = `${where} 失败 errno=?`
        }
        return false
    }

    const inputBuf = Buffer.alloc(INPUT_SIZE)
    inputBuf.writeUInt32LE(INPUT_MOUSE, 0)
    if (x64) inputBuf.writeBigUInt64LE(0n, UNION_OFF + 24)
    else inputBuf.writeUInt32LE(0, UNION_OFF + 20)

    function sendMouse(flags, dx, dy, data, time = 0) {
        inputBuf.writeInt32LE(dx | 0, UNION_OFF)
        inputBuf.writeInt32LE(dy | 0, UNION_OFF + 4)
        inputBuf.writeUInt32LE(data >>> 0, UNION_OFF + 8)
        inputBuf.writeUInt32LE(flags >>> 0, UNION_OFF + 12)
        inputBuf.writeUInt32LE(time >>> 0, UNION_OFF + 16)
        const ok = SendInput(1, inputBuf, INPUT_SIZE) === 1
        if (!ok) captureDiag(`SendInput flags=0x${flags.toString(16)}`)
        return ok
    }

    let cachedW = 0
    let cachedH = 0
    function metrics() {
        if (!cachedW || !cachedH) {
            cachedW = Math.max(1, GetSystemMetrics(0))
            cachedH = Math.max(1, GetSystemMetrics(1))
        }
        return {w: cachedW, h: cachedH}
    }

    function setCursor(px, py) {
        if (!Number.isFinite(px) || !Number.isFinite(py)) return false
        try {
            const ok = SetCursorPos(px, py)
            if (!ok) captureDiag(`SetCursorPos(${px},${py})`)
            return ok
        } catch (e) { return false }
    }

    // 多事件批次：一次 SendInput 原子投递，事件顺序与真实鼠标一致
    function sendBatch(items) {
        const buf = Buffer.alloc(INPUT_SIZE * items.length)
        items.forEach((it, i) => {
            const off = i * INPUT_SIZE
            // union 字段全部相对 off：每条 INPUT 各占 INPUT_SIZE 字节，
            // 漏掉 off 会让各事件互相覆盖同一片 union，只有最后一条的 flags 存活
            buf.writeUInt32LE(INPUT_MOUSE, off)
            buf.writeInt32LE(it.dx | 0, off + UNION_OFF)
            buf.writeInt32LE(it.dy | 0, off + UNION_OFF + 4)
            buf.writeUInt32LE((it.data || 0) >>> 0, off + UNION_OFF + 8)
            buf.writeUInt32LE(it.flags >>> 0, off + UNION_OFF + 12)
            buf.writeUInt32LE((it.time || 0) >>> 0, off + UNION_OFF + 16)
            if (x64) buf.writeBigUInt64LE(0n, off + UNION_OFF + 24)
            else buf.writeUInt32LE(0, off + UNION_OFF + 20)
        })
        try {
            const ok = SendInput(items.length, buf, INPUT_SIZE) === items.length
            if (!ok) captureDiag(`SendInput batch=${items.length}`)
            return ok
        } catch (e) { return false }
    }

    const MOUSEEVENTF_MOVE = 0x0001
    const MOUSEEVENTF_ABSOLUTE = 0x8000

    return {
        screenSize: () => {
            const {w, h} = metrics()
            return {width: w, height: h}
        },
        move: (x, y) => setCursor(x, y),
        tick: () => GetTickCount(),
        doubleClickTime: () => GetDoubleClickTime(),
        button: (btn, down, clicks = 1, time = 0) => {
            const pair = BTN_FLAGS[btn] || BTN_FLAGS[0]
            return sendMouse(down ? pair[0] : pair[1], 0, 0, 0, time)
        },
        // 按下原子化：MOVE|ABSOLUTE + DOWN 同一批次投递，位置随事件携带，
        // 不依赖 SetCursorPos 是否成功或被跳过；与真实鼠标的移动→点击序列一致，
        // 菜单项/桌面图标的命中不再受光标残留状态影响。
        clickAt: (px, py, btn, time = 0) => {
            const {w, h} = metrics()
            const nx = Math.max(0, Math.min(65535, Math.round(px * 65536 / w)))
            const ny = Math.max(0, Math.min(65535, Math.round(py * 65536 / h)))
            const pair = BTN_FLAGS[btn] || BTN_FLAGS[0]
            return sendBatch([
                {flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, dx: nx, dy: ny},
                {flags: pair[0], dx: 0, dy: 0, time}
            ])
        },
        // 系统真实按键态（物理+注入），高位为按下；用于检测残留按下
        buttonState: () => {
            try {
                return {
                    left: (GetAsyncKeyState(0x01) & 0x8000) !== 0,
                    right: (GetAsyncKeyState(0x02) & 0x8000) !== 0
                }
            } catch (e) { return null }
        },
        wheel: (dy) => {
            const steps = wheelSteps(dy)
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
        },
        // 注入拒绝现场（仅 Windows）：上次 SetCursorPos/SendInput 失败时的 errno 与前台进程提权状态
        lastDiag: () => lastInjectDiag,
        selfElevated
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
    // kCGMouseEventClickState 是系统判定双击/三击的直接字段：
    // 1=单击，2=双击第二下。缺失时系统把每次按下都当第一次点击，双击不成立。
    const kCGMouseEventClickState = 1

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
        button: (btn, down, clicks = 1) => {
            let type, button
            if (btn === 2) { type = down ? RIGHT_DOWN : RIGHT_UP; button = 1 }
            else if (btn === 1) { type = down ? OTHER_DOWN : OTHER_UP; button = 2 }
            else { type = down ? LEFT_DOWN : LEFT_UP; button = 0 }
            const ev = createMouse(null, type, lastPos, button)
            if (!ev) return
            // 按下与抬起都要带 clickState，系统据此维护连击计数窗口。
            setField(ev, kCGMouseEventClickState, clicks)
            postEvent(ev)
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
        // 按钮 → 第一下按下的物理像素落点。浏览器 detail>=2 时吸附回该点，
        // 让 Windows 的双击位置差为 0，免受主控端手抖经视频缩放放大的影响。
        this.clickAnchor = new Map()
        // Windows 双击：detail 是浏览器在主控端本地判定的权威信号。
        // 单击立即注入零延迟；d>=2 的第二下把 MSG.time 回溯到第一下之后 60ms，
        // 让窗口管理器按两次 DOWN 的时间差判双击，不受网络延迟影响。
        this.firstDownSeq = null
        this.firstDownTick = 0
        // 系统双击时间阈值（GetDoubleClickTime），启动时从后端读取，缺省 500ms
        this.doubleClickLimit = 500
        // 会话内最小端到端延迟，作时钟偏差基线：净延迟 = 延迟 - 基线
        this.minLag = Infinity
        this.lastSeq = -1
        // 本次被控会话操作统计：点击/按键/滚轮次数与会话起点，供断开时留痕
        this.sessionStats = {startedAt: Date.now(), down: 0, up: 0, kd: 0, ku: 0, wheel: 0}
        // 量化坐标到像素的转换结果复用，避免高频移动反复分配对象
        this.pixel = {px: 0, py: 0}
        // 每秒刷新显示器参数并巡检残留按键
        this.screenTimer = setInterval(() => {
            try { this.#refreshScreen() } catch (e) { /* 忽略单次刷新失败 */ }
            try { this.#releaseStuck() } catch (e) { /* 忽略单次释放失败 */ }
            try { this.#checkButtonResidue() } catch (e) { /* 忽略单次探测失败 */ }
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
            if (this.backend.move(px, py) === false) {
                const now = Date.now()
                if (now - (this.lastMoveFailAt || 0) >= 3000) {
                    this.lastMoveFailAt = now
                    const diag = typeof this.backend.lastDiag === 'function' ? this.backend.lastDiag() : ''
                    logger.warn('INPUT', `定位失败 SetCursorPos (${px},${py})${diag ? '：' + diag : ''}`)
                }
            }
        } catch (err) {
            // 单次定位失败不影响后续事件，跳过即可
        }
    }

    /** 播放单个远端输入事件，按事件类型分派到后端或状态集合。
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
        // 逐条记录按键/点击/释放，落库到 db.json 供卡死回溯；
        // 高频 move/wheel 不记录，避免刷屏淹没关键事件。
        // 延迟 = 主控端发送时间戳 ts 到本机注入的间隔，>1s 说明通道/网络停滞；
        // 与阻塞测量配合可区分「网络拖后」与「主进程被注入 API 卡住」。
        if (evt.t === 'down' || evt.t === 'up' || evt.t === 'kd' || evt.t === 'ku' || evt.t === 'releaseAll') {
            let lag = ''
            if (typeof evt.ts === 'number' && evt.ts > 0) {
                const raw = Math.max(0, Math.min(600000, Date.now() - evt.ts))
                if (raw < this.minLag) this.minLag = raw
                // 两机时钟有偏差时 raw 含固定偏移；净延迟消除偏移看真实抖动
                const net = this.minLag === Infinity ? raw : raw - this.minLag
                lag = ` 延迟=${raw}ms(净=${net}ms)`
            }
            logger.info('INPUT', `注入 ${evt.t} b=${evt.b} d=${evt.d} s=${evt.s}${lag}`)
        }
        const injectStart = Date.now()
        // 会话操作计数：down/up/kd/ku/wheel 各计一次，move 高频不计数
        const st = this.sessionStats
        if (evt.t === 'down') st.down++
        else if (evt.t === 'up') st.up++
        else if (evt.t === 'kd') st.kd++
        else if (evt.t === 'ku') st.ku++
        else if (evt.t === 'wheel') st.wheel++
        try {
            switch (evt.t) {
                case 'screen':
                    return true
                case 'releaseAll':
                    this.releaseAll()
                    break
                case 'move':
                    this.#move(evt.qx, evt.qy)
                    break
                case 'down': {
                    const btn = Number(evt.b) || 0
                    // 浏览器原生点击计数：单击 1、双击第二下 2。作为系统双击判定的直接信号，
                    // 透传给后端设置 clickState（macOS）。
                    const clicks = Number(evt.d) > 0 ? Math.min(3, Math.round(Number(evt.d))) : 1
                    // 移动走不可靠通道会丢包，down 自带最后坐标；按键前补一次同步定位，
                    // 保证按下落在主控端看到的位置。MOVE 在 DOWN 之前，不构成拖拽。
                    const qx = evt.qx, qy = evt.qy
                    let tx = qx, ty = qy
                    if (qx !== undefined && qy !== undefined) {
                        const anchor = this.clickAnchor.get(btn)
                        if (clicks >= 2 && anchor) {
                            // 双击第二下：浏览器已判定为连击，直接落回第一下位置，
                            // Windows 按位置+时间判双击时位置差为 0，不受缩放手抖影响。
                            tx = anchor.qx
                            ty = anchor.qy
                        } else if (clicks <= 1) {
                            // 单击是第一下，记录原始画面量化坐标作为后续双击锚点。
                            this.clickAnchor.set(btn, {qx, qy})
                        }
                    }
                    this.#move(tx, ty)
                    // Windows 按下走 clickAt 原子批次（MOVE|ABSOLUTE + DOWN 一次投递），
                    // 位置随事件携带；#move 的 SetCursorPos 仅作流式移动的兜底。
                    // 双击：系统按「两次 DOWN 的时间差 < GetDoubleClickTime + 位置差 < 容差」判双击。
                    // move 分流后到达间隔通常只有几十~二百 ms，远小于默认阈值 500ms——
                    // 此时 time 传 0 让系统填真实单调时刻，事件序列与真人双击完全一致，最稳。
                    // 只有网络把间隔拖过阈值时才回溯 MSG.time（浏览器 detail 是主控端本地判定，
                    // 信任它），压回 firstDownTick+60ms/下 强制命中。
                    let downTime = 0
                    let gapMs = -1
                    if (process.platform === 'win32' && typeof this.backend.tick === 'function') {
                        const now = this.backend.tick() >>> 0
                        if (clicks >= 2 && this.firstDownSeq !== null) {
                            gapMs = (now - this.firstDownTick) | 0
                            const limit = (this.doubleClickLimit || 500) - 60
                            if (gapMs >= limit) {
                                downTime = (this.firstDownTick + 60 * (clicks - 1)) >>> 0
                            }
                        } else {
                            if (clicks <= 1) {
                                this.firstDownTick = now
                                this.firstDownSeq = evt.s
                            }
                        }
                    }
                    const {px: cpx, py: cpy} = this.#toPixel(tx, ty)
                    const useClickAt = process.platform === 'win32' &&
                        typeof this.backend.clickAt === 'function' &&
                        Number.isFinite(cpx) && Number.isFinite(cpy)
                    const downOk = useClickAt
                        ? this.backend.clickAt(cpx, cpy, btn, downTime)
                        : this.backend.button(btn, true, clicks, downTime)
                    // 注入被系统拒绝（UIPI/输入桌面切换）时必须留痕：历史「菜单点不了」
                    // 的直接证据，否则日志只见事件到达不见注入结果
                    if (downOk === false) {
                        const diag = typeof this.backend.lastDiag === 'function' ? this.backend.lastDiag() : ''
                        logger.warn('INPUT', `按下注入被拒绝 b=${btn} (${cpx},${cpy})${diag ? '：' + diag : ''}`)
                    } else {
                        this.pressedButtons.add(btn)
                        this.pressedAt.set('b' + btn, Date.now())
                    }
                    if (clicks >= 2) {
                        logger.info('INPUT', `双击判定 间隔=${gapMs}ms 阈值=${this.doubleClickLimit}ms 时间=${downTime === 0 ? '真实' : '回溯'}`)
                    }
                    break
                }
                case 'up': {
                    const btn = Number(evt.b) || 0
                    const clicks = Number(evt.d) > 0 ? Math.min(3, Math.round(Number(evt.d))) : 1
                    // up 时间对双击判定无作用，恒传 0 由系统填真实时刻，保持全序列单调
                    if (this.backend.button(btn, false, clicks) !== false) {
                        this.pressedButtons.delete(btn)
                        this.pressedAt.delete('b' + btn)
                    } else {
                        const diag = typeof this.backend.lastDiag === 'function' ? this.backend.lastDiag() : ''
                        logger.warn('INPUT', `抬起注入被拒绝 b=${btn}${diag ? '：' + diag : ''}`)
                    }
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
            this.#logInjectBlock(evt, injectStart)
            return true
        } catch (err) {
            // 单个事件异常不影响后续事件，直接跳过
            this.#logInjectBlock(evt, injectStart)
            return false
        }
    }

    /**
     * 系统按键残留检测：GetAsyncKeyState 反映系统真实（物理+注入）按键态。
     * 系统认为按下而本播放器无对应预期时，说明有过一次 DOWN 没有配对的 UP
     * （历史「左键卡住/点击全失效」的直接根因）：连续两次检测不一致即自动
     * 释放全部按键并记录，把残留从「用户感知卡死」变成「2 秒内自愈+留痕」。
     */
    #checkButtonResidue() {
        if (typeof this.backend.buttonState !== 'function') return
        const sys = this.backend.buttonState()
        if (!sys) return
        const expect = {left: this.pressedButtons.has(0), right: this.pressedButtons.has(2)}
        const residue = (sys.left && !expect.left) || (sys.right && !expect.right)
        if (!residue) {
            this.residueCount = 0
            return
        }
        this.residueCount = (this.residueCount || 0) + 1
        if (this.residueCount >= 2) {
            this.residueCount = 0
            logger.warn('INPUT', `系统按键残留 L=${sys.left ? 'down' : 'up'} R=${sys.right ? 'down' : 'up'} 预期 L=${expect.left ? 'down' : 'up'} R=${expect.right ? 'down' : 'up'}，已自动释放`)
            this.releaseAll()
        }
    }

    /** 注入调用超过 50ms 记录阻塞：SendInput/SetCursorPos 被系统输入队列挂住时的直接证据 */
    #logInjectBlock(evt, start) {
        const dur = Date.now() - start
        if (dur > 50) logger.warn('INPUT', `注入阻塞 ${evt.t} s=${evt.s} 耗时=${dur}ms`)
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
        this.firstDownSeq = null
        for (const code of this.pressedKeys) {
            try {
                if (this.backend.key(code, false) !== false) this.pressedKeys.delete(code)
            } catch (e) { /* 释放失败保留状态，下一轮看门狗重试 */ }
        }
        for (const code of extraCodes) {
            try { this.backend.key(code, false) } catch (e) { /* 忽略释放异常 */ }
        }
        for (const btn of this.pressedButtons) {
            try {
                if (this.backend.button(btn, false) !== false) {
                    this.pressedButtons.delete(btn)
                    this.pressedAt.delete('b' + btn)
                }
            } catch (e) { /* 释放失败保留状态，下一轮看门狗重试 */ }
        }
        for (const key of Array.from(this.pressedAt.keys())) {
            if (!this.pressedKeys.has(key.slice(1)) && !this.pressedButtons.has(Number(key.slice(1)))) {
                this.pressedAt.delete(key)
            }
        }
    }

    destroy() {
        try {
            this.releaseAll()
            this.pressedKeys.clear()
            this.pressedButtons.clear()
            this.pressedAt.clear()
            this.clickAnchor.clear()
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
        if (process.platform === 'win32' && typeof player.backend.doubleClickTime === 'function') {
            try {
                const limit = player.backend.doubleClickTime()
                if (limit > 0) player.doubleClickLimit = limit
            } catch (e) { /* 读取失败用缺省 500ms */ }
            // 本进程权限决定注入可用性：普通权限进程在前台出现提权窗口时，
            // SetCursorPos/SendInput 会被系统整体拒绝——历史上「系统级菜单点不了、
            // 右键后全卡死」的根因。未提权时直接给出结论性提示。
            const elevated = typeof player.backend.selfElevated === 'function' ? player.backend.selfElevated() : null
            logger.success('INPUT', `键鼠注入已就绪（Windows 混合判定 v7：move 分流 + 点击原子化 + 注入拒绝诊断，双击阈值=${player.doubleClickLimit}ms，本进程=${elevated === true ? '管理员' : elevated === false ? '普通权限' : '未知'}）`)
            if (elevated === false) {
                logger.warn('INPUT', '被控端未以管理员运行：前台出现提权窗口（UAC/任务管理器/系统级菜单）期间，鼠标点击会被系统拒绝。请以管理员身份重启被控端')
            }
        } else {
            logger.success('INPUT', '键鼠注入已就绪')
        }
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
        if (player.sessionStats) {
            lastSessionSummary = {...player.sessionStats, endedAt: Date.now()}
        }
        player.destroy()
        player = null
    }
}

// 销毁前的最后一次会话统计快照：断开流程先 stopInput 再取留痕，
// 销毁后仍能读到刚刚结束的会话数据
let lastSessionSummary = null

/** 本次被控会话的操作统计；注入器已销毁时返回最后一次会话的快照 */
function sessionSummary() {
    if (player && player.sessionStats) {
        return {...player.sessionStats, endedAt: Date.now()}
    }
    return lastSessionSummary
}

module.exports = {start, playInput, destroy, sessionSummary, QMAX, RemoteInputReplayer, InputPlayer: RemoteInputReplayer, wheelSteps}
