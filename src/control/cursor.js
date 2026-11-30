'use strict'

/**
 * 跨平台鼠标光标显隐模块（koffi FFI，无 C++ 原生编译产物）
 *
 * 职责：被控端本地鼠标静止时隐藏光标，本地鼠标一动立即显示。
 * 远端注入的鼠标移动不会更新系统"最后用户输入时间"，因此不会被识别为本地活动，
 * 被控时光标保持隐藏；本地用户动一下鼠标即可看见光标并接管。
 *
 * 三端 FFI 后端，各自负责光标显隐与本地活动判定：
 *   Windows — user32.dll  SetSystemCursor 全局透明光标 + GetLastInputInfo 判断本地活动
 *   macOS   — CoreGraphics CGDisplayHideCursor/ShowCursor
 *              + CGEventSourceSecondsSinceLastEventType(HID 状态) 判断本地活动
 *   Linux   — X11 XFixesHideCursor/ShowCursor（无 XFixes 时用透明光标）
 *              + XScreenSaverQueryInfo().idle 判断本地活动
 *
 * 对外 API：
 *   hide() / show() / isHidden() / getError() —— 基础显隐与错误查询
 *   startAutoHide() / stopAutoHide() / isAutoHiding() —— 被控模式动态显隐
 *   noteInjectedInput() / markInjectedAt() —— 由键鼠注入流程在注入前后调用，校准活动判定
 *   resync() —— 系统 UI 交互后重新同步光标状态
 *
 * Windows 后端要点：SetSystemCursor 会销毁传入的句柄，原始光标句柄需先复制出独立副本；
 * CopyImage 的 LR_COPYRETURNORG(4) 只返回系统共享句柄，替换会改写该共享句柄、
 * 无法用于恢复，因此必须传 0。show() 先逐个恢复备份句柄，再调用
 * SystemParametersInfo(SPI_SETCURSORS) 从注册表方案整体重载兜底；该调用只广播变更、
 * 不写注册表，不依赖写权限。两条路径任一条成功即视为恢复成功。
 */

const logger = require('../core/logger')

let koffi = null          // 懒加载的 koffi 模块引用
let backend = null        // 当前平台后端实例，提供 { hide, show, idleMs }
let hidden = false        // 本模块是否已隐藏光标，供 hide/show 幂等判断
let initError = null      // 后端初始化错误（如原生库缺失）
let opError = null        // 最近一次 hide/show 操作产生的错误
let autoTimer = null      // 动态显隐的轮询定时器句柄
let injectSuppressUntil = 0 // 注入抑制窗口截止时刻，窗口内不采用系统空闲时间
let lastInjectAt = 0      // 最近一次远端注入时刻，用于识别被注入刷新的系统 idleMs
const registeredStructs = new Set() // 已注册的 koffi 结构体名称集合，保证同名结构只定义一次

/**
 * 向 koffi 注册结构体类型，供各平台后端在声明 FFI 函数前调用。
 * koffi 的 struct 注册在进程内全局生效，同名重复定义会抛
 * "Type 'Xxx' is already defined"；本函数通过 registeredStructs 记录已注册名称，
 * 保证同名结构只定义一次，后端重建时可安全复用。
 * @param {string} name 结构体类型名
 * @param {object} fields 字段名到 koffi 类型字符串的映射
 */
function defineStruct(name, fields) {
    if (registeredStructs.has(name)) return
    try {
        koffi.struct(name, fields)
    } catch (err) {
        if (!/already|defined|exists/i.test(err.message)) throw err
    }
    registeredStructs.add(name)
}

const POLL_MS = 200       // 动态显隐轮询周期，200ms
const ACTIVE_MS = 800     // 空闲时长低于此值视为本地正在活动
const IDLE_HIDE_MS = 3000 // 空闲时长达到此值（3 秒）时自动隐藏光标
const INJECT_WINDOW_MS = 600 // 注入停止后继续抑制系统时间戳判定的时长
// 系统最后输入时刻晚于最后注入时刻超过此值，才认定为本地物理输入。
// lastInjectAt 由 markInjectedAt() 在事件播放后按系统实际记录的时间戳反推，
// 与 effectiveIdleMs() 的 now - ms 同一时基；此容差只需覆盖一次轮询周期的抖动。
const INJECT_IDLE_TOLERANCE = 300
// 注入事件约 83fps，每次重隐都会让 macOS 的 Quartz 隐藏计数累加。
// 按 30ms 节流后重隐降到约 33fps，万次控制下的计数重建频率显著下降。
const INJECT_HIDE_MIN_MS = 30
let lastInjectHideAt = 0

/** 创建 Windows 后端：SetSystemCursor 全局透明光标隐藏 + GetLastInputInfo 判定本地活动 */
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
    // 结构体必须先于 func() 声明注册：koffi 在声明阶段就解析类型名，
    // LASTINPUTINFO 未注册会抛 "Unknown or invalid type name"，
    // 使 GetLastInputInfo 无法声明、后端本地活动判定不可用。
    defineStruct('LASTINPUTINFO', {cbSize: 'uint32', dwTime: 'uint32'})
    const GetLastInputInfo = user32.func('bool GetLastInputInfo(LASTINPUTINFO* plii)')
    const GetTickCount = kernel32.func('uint32 GetTickCount()')

    // SPI_SETCURSORS=0x0057：从 HKCU\Control Panel\Cursors 方案整体重载系统光标。
    // 这里只广播 SPIF_SENDCHANGE，不传 SPIF_UPDATEINIFILE；后者会把当前方案写回
    // 注册表，在受管策略、远程桌面会话、非管理员环境会返回 FALSE。
    // 重载本身只读注册表，因此不依赖写权限。
    const SPI_SETCURSORS = 0x0057
    const SPIF_SENDCHANGE = 0x02

    // 覆盖全部系统光标形态，使输入框(IBeam)、等待(Wait)、边缘缩放等场景也不露出箭头
    const cursorIds = [
        32512, 32513, 32514, 32515, 32516,
        32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650
    ]
    // 1x1 单色位图：AND=0 / XOR=0 时屏幕像素保持不变，实现真正不可见；
    // AND=0xff/XOR=0 是 1x1 黑点，浅色背景上会显露。每行按 DWORD 对齐共 4 字节。
    const andPlane = new Uint8Array([0, 0, 0, 0])
    const xorPlane = new Uint8Array([0, 0, 0, 0])
    // GetLastInputInfo 只写入 dwTime，cbSize 预置一次即可；
    // 空闲检测每秒轮询 5 次，复用缓冲区避免反复分配指针。
    const lii = Buffer.alloc(8)
    lii.writeUInt32LE(8, 0)
    let saved = []
    let failedIds = []
    let winError = null

    return {
        hide: () => {
            if (saved.length && !failedIds.length) return true
            winError = null
            let ok = false
            // 首次覆盖全部形态，后续只重试上次失败的形态，
            // 已隐藏的项不重复替换，避免输入框等场景露出指针。
            const targets = failedIds.length ? failedIds : cursorIds
            failedIds = []
            for (const id of targets) {
                const origin = LoadCursorW(null, id)
                if (!origin) { failedIds.push(id); continue }
                // fuFlags=0 让系统复制出独立句柄。LR_COPYRETURNORG(4) 返回系统共享句柄，
                // SetSystemCursor 替换会改写该共享句柄，恢复时传回去无法还原光标。
                const backup = CopyImage(origin, 2, 0, 0, 0)
                const blank = CreateCursor(null, 0, 0, 1, 1, andPlane, xorPlane)
                if (!backup || !blank) { failedIds.push(id); continue }
                if (SetSystemCursor(blank, id)) {
                    saved.push({id, backup})
                    ok = true
                } else {
                    failedIds.push(id)
                }
            }
            if (!ok) winError = '系统光标替换失败：未取得任何可恢复的原始光标'
            opError = winError
            return ok
        },
        show: () => {
            // 幂等：没有待恢复备份且无待处理错误时直接返回，
            // 因此重复调用不会广播系统设置变更；存在错误时继续重试恢复。
            if (!saved.length && !winError) {
                failedIds = []
                return true
            }

            // 备份句柄由 SetSystemCursor 销毁，只能使用一次；逐个恢复并统计结果。
            // 恢复失败的句柄记入 failures，交给方案重载或默认光标重建兜底，
            // 单个句柄失败不直接决定整体恢复结论。
            const failures = []
            let restored = 0
            for (const {id, backup} of saved) {
                try {
                    if (SetSystemCursor(backup, id)) restored++
                    else failures.push(id)
                } catch (e) {
                    failures.push(id)
                }
            }
            const backupCount = saved.length
            saved = []
            failedIds = []

            // 方案重载：兜底备份句柄不可用或跨进程残留的透明状态。
            // 先只广播变更（不写注册表），仍失败则用 flags=0 裸重载。
            let reloaded = false
            try {
                reloaded = !!SystemParametersInfoW(SPI_SETCURSORS, 0, null, SPIF_SENDCHANGE)
            } catch (e) { /* 下面裸重载再试 */ }
            if (!reloaded) {
                try {
                    reloaded = !!SystemParametersInfoW(SPI_SETCURSORS, 0, null, 0)
                } catch (e) { /* 交由默认光标重建兜底 */ }
            }

            // 双重兜底：备份恢复失败且方案重载也失败时，重新加载系统默认光标逐个写回，
            // 使所有光标形态都退出透明状态。
            let rebuilt = 0
            if (failures.length && !reloaded) {
                for (const id of failures) {
                    try {
                        const origin = LoadCursorW(null, id)
                        if (!origin) continue
                        const fresh = CopyImage(origin, 2, 0, 0, 0)
                        if (!fresh) continue
                        if (SetSystemCursor(fresh, id)) rebuilt++
                    } catch (e) { /* 尽力而为 */ }
                }
            }

            // OR 判定：无需恢复、备份全部恢复、方案重载成功、失败项全部重建，
            // 任一条成立即视为恢复成功。
            const ok = backupCount === 0 || restored === backupCount ||
                reloaded || restored + rebuilt === backupCount
            winError = ok ? null : (
                `系统光标恢复失败：备份恢复 ${restored}/${backupCount}，` +
                `方案重载失败，默认光标重建 ${rebuilt}/${failures.length}`
            )
            opError = winError
            return ok
        },
        /**
         * 返回自上次本地物理输入（鼠标/键盘）以来的毫秒数，供 effectiveIdleMs 使用。
         * GetLastInputInfo 只统计真实用户输入，SetCursorPos 注入不会更新它，
         * 因此能可靠区分"本地用户动鼠标"与"远端控制端动鼠标"。
         * @returns {number} 空闲毫秒数，调用失败返回 0
         */
        idleMs: () => {
            // LASTINPUTINFO = 两个 DWORD：cbSize + dwTime，共 8 字节。
            // 结构体指针参数需要真实的内存缓冲区，由预置的 lii 承载。
            if (!GetLastInputInfo(lii)) return 0
            const dwTime = lii.readUInt32LE(4)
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

    // 每次重隐都要遍历显示器，逐次查询在线列表会带来 FFI 与数组分配开销。
    // 列表按 2 秒缓存，热插拔后最迟 2 秒纳入新显示器。
    let cachedDisplays = null
    let displayListAt = 0
    const DISPLAY_REFRESH_MS = 2000
    function listDisplays() {
        const now = Date.now()
        if (cachedDisplays && now - displayListAt < DISPLAY_REFRESH_MS) return cachedDisplays
        const ids = new Uint32Array(16)
        const count = new Uint32Array(1)
        const err = CGGetOnlineDisplayList(16, ids, count)
        cachedDisplays = (err === 0 && count[0] > 0)
            ? Array.from(ids).slice(0, count[0])
            : [CGMainDisplayID()]
        displayListAt = now
        return cachedDisplays
    }

    // Quartz 维护 hide cursor count：Hide +1、Show -1，计数归零光标才显示。
    // Dock / 菜单栏属于系统 UI，鼠标经过或点击时 WindowServer 会自动 Show，
    // 抵消本模块累加的计数；hide 因此双次调用留出冗余，show 按当前深度完整回放，
    // 使一次 show 即可把计数归零，不残留隐藏层也不暴露指针。
    let hideDepth = 0
    const HIDE_COPIES = 2
    // 双次隐藏与高频重隐让 hideDepth 随控制时长增长；show() 需回放全部层数。
    // 为使回放调用量有界，hideDepth 达到上限时先归零再重建基础冗余，
    // 使记录值与系统真实计数维持在同一有界区间。
    const MAX_HIDE_DEPTH = 200

    return {
        hide: () => {
            const displays = listDisplays()
            if (hideDepth >= MAX_HIDE_DEPTH) {
                for (const d of displays) {
                    for (let i = 0; i <= hideDepth; i++) CGDisplayShowCursor(d)
                }
                hideDepth = 0
            }
            for (const d of displays) {
                for (let i = 0; i < HIDE_COPIES; i++) CGDisplayHideCursor(d)
            }
            hideDepth += HIDE_COPIES
            return true
        },
        show: () => {
            // 系统可能额外 Show 若干次，这里多回放一层兜底：
            // 计数为 0 时再 Show 是安全的（Apple 文档：计数为 0 直接显示光标）。
            for (const d of listDisplays()) {
                for (let i = 0; i <= hideDepth; i++) CGDisplayShowCursor(d)
            }
            hideDepth = 0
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
        defineStruct('XScreenSaverInfo', {
            display: 'void*',
            window: 'uintptr_t',
            state: 'int',
            idle: 'uintptr_t',
            event_mask: 'uintptr_t',
            event_type: 'int'
        })
        // 函数声明中必须标注 _Out_：koffi 默认把 struct* 当作输入参数，只在调用前
        // 把 JS 对象编码进内存，不会将函数填充的结果拷贝回 JS。
        // 标注后 info.idle 才能拿到 XScreenSaverQueryInfo 写入的空闲毫秒数。
        const XScreenSaverQueryInfo = xss.func(
            'int XScreenSaverQueryInfo(void* display, uintptr_t window, _Out_ XScreenSaverInfo* info)'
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
        // 初始化成功后清空 initError：getError() 据此返回当前状态，
        // 页面追踪面板读取它来显示后端是否可用。
        initError = null
    } catch (err) {
        initError = err.message
        backend = null
        logger.error('CURSOR', '光标控制模块初始化失败，显隐功能暂不可用', err)
    }
    return backend
}

/**
 * 强制调用后端 hide()，忽略 hidden 幂等标志。
 *
 * 调用时机：noteInjectedInput() 每次注入时、startAutoHide() 的隐藏态轮询中。
 * macOS 在 CGEventPost(HID) 注入鼠标事件后会自动显示光标，本模块的 hidden 标志
 * 无法反映这一变化，因此被控期间每次都真正重隐一次，不依赖幂等判断。
 * @returns {boolean} 后端隐藏是否成功
 */
function forceHide() {
    const b = ensureBackend()
    if (!b) return false
    opError = null
    const ok = b.hide()
    hidden = ok
    return ok
}

/** 隐藏光标（幂等）：已隐藏时直接返回 true，否则调用 forceHide()。@returns {boolean} 隐藏是否成功 */
function hide() {
    if (hidden) return true
    return forceHide()
}

/**
 * 清除注入抑制状态：重置 lastInjectAt 与 injectSuppressUntil。
 * 调用时机：进入被控（startAutoHide）与退出被控（stopAutoHide）时，由会话切换驱动。
 *
 * 注意：本地物理接管（show()）不调用本函数。lastInjectAt 是区分
 * "注入刷新的系统时间戳"与"本地物理输入"的唯一基准，保留它才能让 effectiveIdleMs
 * 把后续注入识别为远端事件。
 */
function resetInjectState() {
    lastInjectAt = 0
    injectSuppressUntil = 0
    lastInjectHideAt = 0
}

/** 显示/恢复光标（幂等）；成功 true，失败 false */
function show() {
    const b = ensureBackend()
    if (!b) return false
    opError = null
    // 不因 hidden=false 跳过后端恢复：show() 的失败状态由后端自行判断，
    // 本模块每次都调用后端 show()，由后端的幂等逻辑跳过无待恢复状态的重复调用。
    const ok = b.show()
    // 无论部分恢复是否成功都必须清状态，否则后续 hide() 会被 hidden=true 挡住。
    hidden = false
    // 保留 lastInjectAt：后续注入仍会刷新系统"最后输入时间"，
    // 依靠这个基准把它们识别为远端事件，光标才能继续隐藏。
    return ok
}

/**
 * 远端键鼠注入前由注入流程调用：开启抑制窗口并强制隐藏光标。
 *
 * Windows 的 mouse_event/keybd_event、macOS 的 CGEventPost(HID)、Linux 的 XTest
 * 都会刷新系统"最后输入时间"。注入活跃期内 idleMs 不用于判断本地活动：
 * 进入被控的瞬间本地输入时间可能很小，若据此判定会误认为本地活动。
 * 本函数把注入活跃期统一视为远端控制、强制隐藏；抑制窗口（600ms）过后
 * 恢复真实 idle 检测，本地用户物理动鼠标即可显示并接管。
 * @returns {void}
 */
function noteInjectedInput() {
    const b = ensureBackend()
    if (!b) return
    // 这里只开抑制窗口：注入期间系统时间戳不可信，autoTimer 不据此判本地活动。
    // lastInjectAt 不在此时用 Date.now() 记录，事件播放后由 markInjectedAt 反推
    // 系统实际记录的时间戳，作为与 idleMs 同一时基的比较基准。
    const now = Date.now()
    injectSuppressUntil = now + INJECT_WINDOW_MS
    // 首个注入事件立即重隐，其后按 30ms 节流。macOS 的 CGEventPost 会自动显示光标，
    // 节流窗口内 hidden 标志维持隐藏态，autoTimer 继续按轮询周期兜底重隐。
    if (now - lastInjectHideAt >= INJECT_HIDE_MIN_MS) {
        lastInjectHideAt = now
        forceHide()
    }
}

/**
 * 注入完成后登记系统实际记录的最后输入时刻，供 effectiveIdleMs 判定活动来源。
 *
 * 调用时机：input.playInput 播放事件之后，此时 getLastInputInfo / HID 空闲时间
 * 才反映这次注入。用 now - idleMs 反推系统时间戳作为 lastInjectAt，与
 * effectiveIdleMs 中的 now - ms 处于同一时基，据此区分最后输入来自远端注入
 * （继续隐藏）还是本地物理操作（立即显示）。基准需与系统时间戳对齐，
 * 偏差会让两类输入被错误归类。
 */
function markInjectedAt() {
    const b = ensureBackend()
    if (!b) return
    const now = Date.now()
    let idle = 0
    try { idle = Math.max(0, Number(b.idleMs()) || 0) } catch (e) { /* 检测失败按 now 记 */ }
    lastInjectAt = now - idle
    injectSuppressUntil = now + INJECT_WINDOW_MS
}

/**
 * 返回供动态显隐使用的空闲时长：注入抑制窗口内返回 IDLE_HIDE_MS（静止态），
 * 使被注入刷新的系统时间戳不会让光标显露。
 * @param {object} b 当前平台后端，需提供 idleMs()
 * @returns {number} 空闲毫秒数
 */
function effectiveIdleMs(b) {
    if (!b || typeof b.idleMs !== 'function') return 0
    const now = Date.now()
    // 注入窗口内系统时间戳已被注入刷新，直接返回静止态，保证保持隐藏
    if (now < injectSuppressUntil) return IDLE_HIDE_MS
    let ms = 0
    try { ms = b.idleMs() } catch (e) { return 0 }
    // mouse_event / CGEventPost(HID) / XTest 都会刷新系统"最后输入时间"。
    // 注入停止后 idleMs 归零，抑制窗口一过其值会落在 600~800ms 区间，
    // 单看 idleMs 会误判为本地活动。判定方法：系统最后输入时刻 = now - ms；
    // 若它未晚于 lastInjectAt（含容差），说明最后输入来自注入，继续视为静止；
    // 只有本地真实动过鼠标才返回真实 idleMs。
    if (lastInjectAt > 0 && now - ms <= lastInjectAt + INJECT_IDLE_TOLERANCE) {
        return IDLE_HIDE_MS
    }
    return ms
}

/**
 * 启动被控模式的动态显隐：启动轮询定时器，本地鼠标静止超过 3 秒隐藏，一动立即显示。
 * 远端注入经 noteInjectedInput 开启抑制窗口，窗口内不把注入刷新的时间戳当作本地活动。
 * @returns {boolean} 是否已处于动态显隐状态
 */
function startAutoHide() {
    if (autoTimer) return true
    // 启动时重置注入基准，使本轮 idle 判定从干净状态开始，
    // 不沿用会话之外的注入时间戳。
    resetInjectState()
    const b = ensureBackend()
    if (!b) return false
    // 进入被控时若本地正在操作则先不隐藏，使本机光标保持可见；
    // 控制端开始注入后，noteInjectedInput 会立刻 forceHide 接管。
    const idle = typeof b.idleMs === 'function' ? effectiveIdleMs(b) : IDLE_HIDE_MS
    if (idle >= ACTIVE_MS) forceHide()
    autoTimer = setInterval(() => {
        try {
            // 抑制窗口内系统空闲时钟由注入 / 系统 UI 点击刷新，不能据此判本地接管。
            // 否则 Dock 交互的 idle 归零会触发 show()，回放全部 hide 层数后
            // 指针停在 Dock 上被系统接管，后续 forceHide 再也藏不住。
            if (Date.now() < injectSuppressUntil) {
                if (hidden || process.platform === 'darwin') forceHide()
                return
            }
            const ms = effectiveIdleMs(b)
            if (ms < ACTIVE_MS) {
                if (hidden) show()           // 明确的本地物理活动 → 立即显示、随时接管
            } else if (hidden || ms >= IDLE_HIDE_MS) {
                // 隐藏态在 800~3000ms 中间态也持续重隐：macOS 的 Dock / 菜单栏
                // 属于系统 UI，鼠标经过时会自动显示光标；仅在静止满 3 秒时重隐
                // 会使光标离开 Dock 后持续显露。显示态的中间态保持不闪回。
                forceHide()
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
    // 无论 show() 是否成功，退出被控都要先作废注入基准。
    resetInjectState()
    return show()
}

/** 查询当前是否处于被控动态显隐模式。@returns {boolean} */
function isAutoHiding() {
    return autoTimer !== null
}

/**
 * 系统 UI 交互（Dock / 菜单栏托盘点击）后重新同步光标状态，由相关交互流程调用。
 *
 * 这类点击会刷新系统"最后输入时间"。这里不清除注入基准，而是把这次交互
 * 登记为注入时刻并开启抑制窗口，再强制重隐：若清零基准，autoTimer 会把
 * Dock 点击的空闲归零判为本地接管而调用 show()，show() 回放全部 hide 层数，
 * 此后指针停在 Dock 上被 WindowServer 接管，forceHide 再也无法重新隐藏。
 * 只在被控动态显隐期间生效；非被控时不动光标。
 * @returns {boolean} 是否执行了同步
 */
function resync() {
    if (!autoTimer) return false
    markInjectedAt()
    forceHide()
    return true
}

/** 当前光标是否被本模块隐藏。@returns {boolean} */
function isHidden() {
    return hidden
}

/** 获取最近一次初始化或操作错误（null 表示无错误） */
function getError() {
    return initError || opError
}

module.exports = {
    hide, forceHide, show, isHidden, getError,
    startAutoHide, stopAutoHide, isAutoHiding, resync,
    noteInjectedInput, markInjectedAt
}
