'use strict'

/**
 * 跨平台透明光标模块（koffi FFI，无 C++ 原生编译产物）
 *
 * 核心方案：被控期间把系统光标替换为一张全透明图像，而不是对抗系统隐藏计数。
 * 光标在系统层面始终可见、位置与移动完全正常，屏幕采集画面里看不到指针；
 * 本地用户物理动鼠标/键盘时立即恢复真实光标，随时接管。
 * macOS 的 Dock 自动 Show、hide 计数膨胀、物理拉回等问题在本方案下都不存在。
 *
 * 三端后端统一提供 { hide, show, idleMs, getError }：
 *   Windows — user32.dll SetSystemCursor 透明 HCURSOR + GetLastInputInfo
 *   macOS   — AppKit 透明 NSCursor（1x1 空白 NSImage）
 *              + CGEventSourceSecondsSinceLastEventType(HID 状态) 判断本地活动
 *   Linux   — X11 XCreatePixmapCursor 透明 Xcursor
 *              + XScreenSaverQueryInfo().idle 判断本地活动
 *
 * 对外 API 保持原有签名，调用方无需跟随方案切换改动：
 *   hide() / forceHide() / show() / isHidden() / getError()
 *   startAutoHide() / stopAutoHide() / isAutoHiding() / resync()
 *   noteInjectedInput() / markInjectedAt() / setParkHandler()
 *
 * setParkHandler 保留兼容入口但不再执行物理归位：透明光标不依赖隐藏计数，
 * 光标停在 Dock 或菜单栏不会让系统夺取控制权，因此不需要把物理落点拉回工作区。
 */

const logger = require('../core/logger')

let koffi = null          // 懒加载的 koffi 模块引用
let backend = null        // 当前平台后端实例，提供 { hide, show, idleMs, getError }
let hidden = false        // 本模块是否处于透明光标态，供 hide/show 幂等判断
let initError = null      // 后端初始化错误（如原生库缺失）
let opError = null        // 最近一次 hide/show 操作产生的错误
let autoTimer = null      // 被控态轮询定时器句柄
let injectSuppressUntil = 0 // 注入抑制窗口截止时刻，窗口内不采用系统空闲时间
let lastInjectAt = 0      // 最近一次远端注入时刻，用于识别被注入刷新的系统 idleMs
let localTakeoverUntil = 0 // 本地物理接管截止时刻，期间保持真实光标不被注入盖回透明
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
        // koffi 对同名结构的报错文案可能是 "already defined" 或 "Duplicate type name"，
        // 两种都要吞掉，否则别的模块先注册同名结构会让本后端初始化失败。
        if (!/already|defined|exists|duplicate/i.test(err.message)) throw err
    }
    registeredStructs.add(name)
}

const POLL_MS = 40        // 被控态轮询周期，40ms：本地物理输入尽快恢复真实光标
const ACTIVE_MS = 800     // 空闲时长低于此值视为本地正在活动
const IDLE_HIDE_MS = 3000 // 空闲时长达到此值（3 秒）时自动切换透明光标
const INJECT_WINDOW_MS = 600 // 注入停止后继续抑制系统时间戳判定的时长
// 系统最后输入时刻晚于最后注入时刻超过此值，才认定为本地物理输入。
// lastInjectAt 由 markInjectedAt() 在事件播放后按系统实际记录的时间戳反推，
// 与 effectiveIdleMs() 的 now - ms 同一时基；此容差只需覆盖一次轮询周期的抖动。
const INJECT_IDLE_TOLERANCE = 60

/** 创建 Windows 后端：SetSystemCursor 透明 HCURSOR 替换 + GetLastInputInfo 判定本地活动 */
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
    // LASTINPUTINFO 未注册会抛 "Unknown or invalid type name"。
    defineStruct('LASTINPUTINFO', {cbSize: 'uint32', dwTime: 'uint32'})
    const GetLastInputInfo = user32.func('bool GetLastInputInfo(LASTINPUTINFO* plii)')
    const GetTickCount = kernel32.func('uint32 GetTickCount()')

    // SPI_SETCURSORS=0x0057：从 HKCU\Control Panel\Cursors 方案整体重载系统光标。
    // 这里只广播 SPIF_SENDCHANGE，不传 SPIF_UPDATEINIFILE；后者会把当前方案写回
    // 注册表，在受管策略、远程桌面会话、非管理员环境会返回 FALSE。
    const SPI_SETCURSORS = 0x0057
    const SPIF_SENDCHANGE = 0x02

    // 覆盖全部系统光标形态，使输入框(IBeam)、等待(Wait)、边缘缩放等场景也不露出箭头
    const cursorIds = [
        32512, 32513, 32514, 32515, 32516,
        32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650
    ]
    // 1x1 单色位图：AND=0 / XOR=0 时不绘制任何像素，得到真正不可见的透明光标；
    // AND=0xff/XOR=0 是 1x1 黑点，浅色背景上会显露。每行按 DWORD 对齐共 4 字节。
    const andPlane = new Uint8Array([0, 0, 0, 0])
    const xorPlane = new Uint8Array([0, 0, 0, 0])
    // GetLastInputInfo 只写入 dwTime，cbSize 预置一次即可；
    // 空闲检测每秒轮询多次，复用缓冲区避免反复分配指针。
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
            // 已透明化的项不重复替换，避免输入框等场景露出指针。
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
        /** 返回自上次本地物理输入以来的毫秒数；注入不更新它，据此区分输入来源。 */
        idleMs: () => {
            if (!GetLastInputInfo(lii)) return 0
            const dwTime = lii.readUInt32LE(4)
            // GetTickCount 与 dwTime 都是 32 位毫秒，差值用无符号处理回绕
            return (GetTickCount() - dwTime) >>> 0
        },
        getError: () => winError
    }
}

/**
 * 创建 macOS 后端：1x1 空白 NSImage 构造透明 NSCursor + HID 空闲时间。
 *
 * NSCursor set 写入的是系统当前光标图像，不会累加隐藏计数，也不要求调用者前台。
 * 因此鼠标经过 Dock/菜单栏时 WindowServer 不会"抵消隐藏"，光标位置与移动照常工作，
 * 屏幕采集画面里则是透明的。恢复时 set 回 arrowCursor，后续 AppKit 会按悬停控件
 * 自动换成 IBeam/手型等形态。
 */
function createMacBackend() {
    const objc = koffi.load('/usr/lib/libobjc.A.dylib')
    koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit')
    const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')

    // objc_msgSend 必须按参数形态声明固定签名，可变参数签名在 koffi 下无法直接调用。
    defineStruct('NSPoint', {x: 'double', y: 'double'})
    defineStruct('NSSize', {width: 'double', height: 'double'})
    const getClass = objc.func('void* objc_getClass(char* name)')
    const sel = objc.func('void* sel_registerName(char* name)')
    const send0 = objc.func('void* objc_msgSend(void* self, void* cmd)')
    const sendSize = objc.func('void* objc_msgSend(void* self, void* cmd, NSSize size)')
    const sendImgPoint = objc.func('void* objc_msgSend(void* self, void* cmd, void* img, NSPoint point)')

    const NSImage = getClass('NSImage')
    const NSCursor = getClass('NSCursor')
    if (!NSImage || !NSCursor) throw new Error('无法加载 AppKit 光标类')

    const S = {
        alloc: sel('alloc'),
        initWithSize: sel('initWithSize:'),
        initWithImageHotSpot: sel('initWithImage:hotSpot:'),
        set: sel('set'),
        arrowCursor: sel('arrowCursor'),
        release: sel('release')
    }
    if (!S.alloc || !S.initWithSize || !S.initWithImageHotSpot || !S.set || !S.arrowCursor) {
        throw new Error('AppKit 光标选择器缺失，无法创建透明光标')
    }

    const CGEventSourceSecondsSinceLastEventType = cg.func(
        'double CGEventSourceSecondsSinceLastEventType(int sourceState, uint32_t eventType)'
    )
    // kCGEventSourceStateHIDSystemState=1，kCGAnyInputEventType=0x7fffffff：只看物理 HID 输入
    const kHIDSystemState = 1
    const kAnyInputEventType = 0x7fffffff

    // 1x1 未绘制的 NSImage 天然全透明，作为光标图像即"看不见的光标"。
    // 构造一次长期持有，hide/show 只是 set 切换，不做重复分配。
    const img = sendSize(send0(NSImage, S.alloc), S.initWithSize, {width: 1, height: 1})
    const blank = sendImgPoint(send0(NSCursor, S.alloc), S.initWithImageHotSpot, img, {x: 0, y: 0})
    if (!img || !blank) throw new Error('透明 NSCursor 创建失败')

    return {
        hide: () => {
            send0(blank, S.set)
            return true
        },
        show: () => {
            // arrowCursor 是自动释放对象，set 之后由 AppKit 按悬停控件再次调整形态
            send0(send0(NSCursor, S.arrowCursor), S.set)
            return true
        },
        idleMs: () => Math.max(0, CGEventSourceSecondsSinceLastEventType(
            kHIDSystemState, kAnyInputEventType
        ) * 1000),
        getError: () => null
    }
}

/** 创建 Linux/X11 后端：透明 Xcursor 替换 + XScreenSaver 空闲时间 */
function createLinuxBackend() {
    const x11 = koffi.load('libX11.so.6')
    const XOpenDisplay = x11.func('void* XOpenDisplay(char* name)')
    const XDefaultRootWindow = x11.func('uintptr_t XDefaultRootWindow(void* display)')
    const XFlush = x11.func('int XFlush(void* display)')
    const XCreateBitmapFromData = x11.func(
        'uintptr_t XCreateBitmapFromData(void* display, uintptr_t drawable, char* data, unsigned int width, unsigned int height)'
    )
    const XCreatePixmapCursor = x11.func(
        'uintptr_t XCreatePixmapCursor(void* display, uintptr_t source, uintptr_t mask, void* foreground, void* background, unsigned int x, unsigned int y)'
    )
    const XDefineCursor = x11.func('int XDefineCursor(void* display, uintptr_t window, uintptr_t cursor)')
    const XUndefineCursor = x11.func('int XUndefineCursor(void* display, uintptr_t window)')

    // XDefineCursor(root) 只影响未自设 cursor 的窗口；应用窗口的箭头/IBeam
    // 会自行绘制，透明 root cursor 在这些窗口上完全无效。XFixes 在服务端
    // 隐藏窗口及其全部后代的光标，不受应用自设 cursor 影响，是 X11 上唯一
    // 能全局透明化的入口。库不可用时退回 XDefineCursor 兜底。
    let XFixesHideCursor = null
    let XFixesShowCursor = null
    try {
        const xfixes = koffi.load('libXfixes.so.3')
        XFixesHideCursor = xfixes.func('void XFixesHideCursor(void* display, uintptr_t window)')
        XFixesShowCursor = xfixes.func('void XFixesShowCursor(void* display, uintptr_t window)')
    } catch (e) {
        XFixesHideCursor = null
        XFixesShowCursor = null
    }

    const display = XOpenDisplay(null)
    if (!display) throw new Error('无法打开 X11 显示（检查 DISPLAY 或 Wayland 会话）')
    const root = XDefaultRootWindow(display)

    // 全 0 位图生成的 pixmap cursor 不绘制任何像素，得到真正不可见的透明光标
    const blankPixels = new Uint8Array(1)
    const bitmap = XCreateBitmapFromData(display, root, blankPixels, 1, 1)
    const blankCursor = XCreatePixmapCursor(display, bitmap, bitmap, null, null, 0, 0)
    if (!blankCursor) throw new Error('透明 Xcursor 创建失败')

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
        // 函数声明中必须标注 _Out_：koffi 默认把 struct* 当作输入参数，不会把函数填充的结果拷贝回 JS
        const XScreenSaverQueryInfo = xss.func(
            'int XScreenSaverQueryInfo(void* display, uintptr_t window, _Out_ XScreenSaverInfo* info)'
        )
        idleMs = () => {
            const info = {}
            if (XScreenSaverQueryInfo(display, root, info) === 0) return 0
            return Number(info.idle || 0)
        }
    } catch (e) {
        // libXss 缺失时退化：idleMs 返回 0，光标保持透明，不会卡在异常态
    }

    // XFixes hide/show 是计数语义：40ms 轮询每轮都调用会让计数膨胀，
    // 退出后一次 show 无法归零。这里按状态切换边沿调用，hide 幂等。
    let xfixesHidden = false

    return {
        hide: () => {
            if (XFixesHideCursor) {
                if (!xfixesHidden) {
                    XFixesHideCursor(display, root)
                    xfixesHidden = true
                }
            } else {
                XDefineCursor(display, root, blankCursor)
            }
            XFlush(display)
            return true
        },
        show: () => {
            if (XFixesHideCursor) {
                if (xfixesHidden) {
                    XFixesShowCursor(display, root)
                    xfixesHidden = false
                }
            } else {
                XUndefineCursor(display, root)
            }
            XFlush(display)
            return true
        },
        idleMs,
        getError: () => null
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
        logger.error('CURSOR', '透明光标模块初始化失败，显隐功能暂不可用', err)
    }
    return backend
}

/**
 * 强制把系统光标设为透明图像，忽略 hidden 幂等标志。
 *
 * 透明 NSCursor 是赋值语义而非计数语义：重复 set 同一图像不会累加层数，
 * 本地接管后的恢复只需一次 arrowCursor set。应用切换可能改写当前光标图像，
 * 因此被控态轮询仍持续调用本函数，把图像重新覆盖回透明。
 * @returns {boolean} 后端设置是否成功
 */
function forceHide() {
    const b = ensureBackend()
    if (!b) return false
    // 本地物理接管窗口内不透明化：否则远端下一帧注入会把刚恢复的指针立刻盖回透明。
    if (isLocalTakeover()) {
        if (hidden) show()
        return true
    }
    opError = null
    const ok = b.hide()
    hidden = ok
    return ok
}

/** 设为透明光标（幂等）：已透明时直接返回 true，否则调用 forceHide()。 */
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
    localTakeoverUntil = 0
}

/**
 * 注入前检测本地物理接管：比较系统"最后输入时刻"与最近注入基准，
 * 若最后输入明显晚于注入，说明本地用户刚动过鼠标，开启接管窗口并恢复真实光标。
 * 该检测在 playInput 之前调用，此时系统时间戳尚未被本次注入刷新。
 * @returns {boolean} 是否检测到本地接管
 */
function checkLocalTakeover() {
    const b = ensureBackend()
    if (!b || lastInjectAt <= 0 || typeof b.idleMs !== 'function') return false
    let ms = 0
    try { ms = Math.max(0, Number(b.idleMs()) || 0) } catch (e) { return false }
    const now = Date.now()
    // 系统最后输入时刻晚于最近注入基准 → 本地物理输入
    if (now - ms <= lastInjectAt + INJECT_IDLE_TOLERANCE) return false
    localTakeoverUntil = now + IDLE_HIDE_MS
    show()
    return true
}

/** 当前是否处于本地物理接管窗口内（用于注入流程跳过透明化） */
function isLocalTakeover() {
    return Date.now() < localTakeoverUntil
}

/** 恢复系统真实光标（幂等）；成功 true，失败 false */
function show() {
    const b = ensureBackend()
    if (!b) return false
    opError = null
    // 不因 hidden=false 跳过后端恢复：后端自行判断是否需要恢复，
    // 本地用户主动接管时即使标志未置位也要确保光标可见。
    const ok = b.show()
    // 无论部分恢复是否成功都必须清状态，否则后续 hide() 会被 hidden=true 挡住。
    hidden = false
    return ok
}

/**
 * 远端键鼠注入前由注入流程调用：开启抑制窗口并强制设为透明光标。
 *
 * Windows 的 mouse_event/keybd_event、macOS 的 CGEventPost(HID)、Linux 的 XTest
 * 都会刷新系统"最后输入时间"。注入活跃期内 idleMs 不用于判断本地活动：
 * 进入被控的瞬间本地输入时间可能很小，若据此判定会误认为本地活动。
 * @returns {void}
 */
function noteInjectedInput() {
    const b = ensureBackend()
    if (!b) return
    // 这里只开抑制窗口：注入期间系统时间戳不可信，autoTimer 不据此判本地活动。
    // lastInjectAt 不在此时用 Date.now() 记录，事件播放后由 markInjectedAt 反推
    // 系统实际记录的时间戳，作为与 idleMs 同一时基的比较基准。
    injectSuppressUntil = Date.now() + INJECT_WINDOW_MS
    forceHide()
}

/**
 * 注入完成后登记系统实际记录的最后输入时刻，供 effectiveIdleMs 判定活动来源。
 *
 * 调用时机：input.playInput 播放事件之后，此时 getLastInputInfo / HID 空闲时间
 * 才反映这次注入。用 now - idleMs 反推系统时间戳作为 lastInjectAt，与
 * effectiveIdleMs 中的 now - ms 处于同一时基，据此区分最后输入来自远端注入
 * （继续透明）还是本地物理操作（立即恢复真实光标）。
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
 * 返回供动态显隐使用的空闲时长：注入窗口内返回 IDLE_HIDE_MS（静止态），
 * 使被注入刷新的系统时间戳不会让光标恢复。
 * @param {object} b 当前平台后端，需提供 idleMs()
 * @returns {number} 空闲毫秒数
 */
function effectiveIdleMs(b) {
    if (!b || typeof b.idleMs !== 'function') return 0
    const now = Date.now()
    let ms = 0
    try { ms = b.idleMs() } catch (e) { return 0 }
    // mouse_event / CGEventPost(HID) / XTest 都会刷新系统"最后输入时间"。
    // 判定方法：系统最后输入时刻 = now - ms。该时刻未晚于 lastInjectAt（含容差）
    // 说明最后输入来自远端注入，继续视为静止；明显晚于注入基准则是本地物理输入。
    //
    // 抑制窗口内不能无条件返回静止：远端持续注入时 suppressUntil 每帧被刷新，
    // 若在此直接返回 IDLE_HIDE_MS，本地物理动鼠标会被永久吞掉、指针再也出不来。
    // 这里同样做时间戳比对——本地输入晚于最近一次注入基准就允许接管。
    if (lastInjectAt > 0 && now - ms <= lastInjectAt + INJECT_IDLE_TOLERANCE) {
        return IDLE_HIDE_MS
    }
    // 抑制窗口内且尚无注入基准：系统时间不可信，按静止处理，
    // 避免进入被控瞬间本地残留输入被误判为接管。
    if (now < injectSuppressUntil && lastInjectAt <= 0) return IDLE_HIDE_MS
    return ms
}

/**
 * 启动被控模式的动态显隐：启动轮询定时器，本地鼠标静止超过 3 秒设为透明光标，
 * 本地一动立即恢复真实光标。远端注入经 noteInjectedInput 开启抑制窗口，
 * 窗口内不把注入刷新的时间戳当作本地活动。
 * @returns {boolean} 是否已处于被控动态显隐状态
 */
function startAutoHide() {
    if (autoTimer) return true
    // 启动时重置注入基准，使本轮 idle 判定从干净状态开始，
    // 不沿用会话之外的注入时间戳。
    resetInjectState()
    const b = ensureBackend()
    if (!b) return false
    // 进入被控时若本地正在操作则先不透明，使本机光标保持可见；
    // 控制端开始注入后，noteInjectedInput 会立刻透明化接管。
    const idle = typeof b.idleMs === 'function' ? effectiveIdleMs(b) : IDLE_HIDE_MS
    if (idle >= ACTIVE_MS) forceHide()
    autoTimer = setInterval(() => {
        try {
            // 不再无条件跳过抑制窗口：持续注入时该窗口每帧刷新，硬跳过会吞掉
            // 本地物理输入。来源判定统一交给 effectiveIdleMs 的时间戳比对。
            const ms = effectiveIdleMs(b)
            if (ms < ACTIVE_MS) {
                if (hidden) show()           // 明确的本地物理活动 → 恢复真实光标、随时接管
            } else {
                // 静止态持续覆盖：应用切换可能改写当前光标图像，重新设为透明。
                // 透明 NSCursor 是赋值语义，重复 set 不会累加隐藏计数。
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
 * 这类点击会刷新系统"最后输入时间"并让目标应用改写光标图像；这里把它登记为
 * 注入时刻并开启抑制窗口，再强制透明化。只在被控动态显隐期间生效；
 * 非被控时不动光标。
 * @returns {boolean} 是否执行了同步
 */
function resync() {
    if (!autoTimer) return false
    markInjectedAt()
    forceHide()
    return true
}

/** 当前光标是否被本模块设为透明。@returns {boolean} */
function isHidden() {
    return hidden
}

/** 获取最近一次初始化或操作错误（null 表示无错误） */
function getError() {
    return initError || opError
}

/**
 * 兼容旧调用的归位回调注册入口。透明光标不依赖隐藏计数，光标停在 Dock/菜单栏
 * 不会让系统夺取控制权，因此不再执行物理归位；保留入口避免调用方改动。
 * @param {Function|null} fn 无参归位函数，本方案下忽略
 */
function setParkHandler(fn) {
    void fn
}

module.exports = {
    hide, forceHide, show, isHidden, getError,
    startAutoHide, stopAutoHide, isAutoHiding, resync,
    noteInjectedInput, markInjectedAt, checkLocalTakeover, isLocalTakeover, setParkHandler
}
