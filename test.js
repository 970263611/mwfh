'use strict'

/**
 * mwfh 统一测试入口（纯 Node，无需 Electron GUI，不依赖任何命令行开关）
 *
 * 用法：
 *   node test.js                    运行全部自动化断言（默认）
 *   node test.js all                同上
 *   node test.js cursor check       诊断光标后端是否可用（隐藏后立即恢复）
 *   node test.js cursor watch [秒]  隐藏光标供肉眼观察，到时自动恢复；不带秒数按回车/Ctrl+C 恢复
 *   node test.js cursor status      查询光标当前状态
 *
 * 自动化断言覆盖：光标显隐幂等、主控端黑边归一化、被控端量化→像素映射、端到端闭环。
 * 断言通过 mock 加载项目真实模块，不修改产品代码、不依赖任何测试专用参数。
 */

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const Module = require('node:module')
const readline = require('node:readline')

const cursor = require('./cursor')

// ==================== 测试辅助：mock require ====================
/** 在 fn 执行期间拦截指定模块的 require，返回后自动还原 */
function withMocks(mocks, fn) {
    const orig = Module._load
    Module._load = function (request, parent, isMain) {
        if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request]
        return orig.call(this, request, parent, isMain)
    }
    try {
        return fn()
    } finally {
        Module._load = orig
    }
}

// ==================== 光标肉眼验证子命令 ====================
function cursorTool(cmd, secArg) {
    const line = (s) => console.log(s)
    function restoreOnExit() {
        if (cursor.isHidden()) {
            cursor.show()
            line('[自检] 退出前已恢复光标')
        }
    }
    process.on('exit', restoreOnExit)
    process.on('SIGINT', () => process.exit(0))

    function diag(label, ok) {
        line(`[自检] ${label}：${ok ? '成功' : '失败'}`)
        const err = cursor.getError()
        if (err) line(`[自检] 后端错误：${err}`)
    }

    switch (cmd) {
        case 'check': {
            const h = cursor.hide()
            diag('隐藏（API 调用）', h)
            const s = cursor.show()
            diag('恢复（API 调用）', s)
            line(`[自检] 结论：${h && s ? '后端可用，可用 cursor watch 做肉眼验证' : '后端不可用，先看上面的错误信息'}`)
            break
        }
        case 'watch': {
            const ok = cursor.hide()
            diag('隐藏（API 调用）', ok)
            if (!ok) break
            line('[自检] 光标已隐藏。把鼠标移到桌面、浏览器、输入框、窗口边缘，肉眼确认是否都看不见光标。')
            if (secArg !== undefined && !Number.isNaN(Number(secArg))) {
                const ms = Math.max(1, Number(secArg)) * 1000
                line(`[自检] ${ms / 1000} 秒后自动恢复…`)
                setTimeout(() => {
                    cursor.show()
                    line('[自检] 已自动恢复，请确认光标重新出现。')
                }, ms)
            } else {
                line('[自检] 按回车键或 Ctrl+C 恢复光标。')
                const rl = readline.createInterface({input: process.stdin, output: process.stdout})
                rl.question('', () => {
                    rl.close()
                    cursor.show()
                    line('[自检] 已恢复，请确认光标重新出现。')
                })
            }
            break
        }
        case 'status':
            line(`[自检] 当前隐藏状态：${cursor.isHidden() ? '已隐藏' : '正常显示'}`)
            line(`[自检] 后端错误：${cursor.getError() || '无'}`)
            break
        default:
            line('未知子命令。可用：check | watch [秒] | status')
    }
}

// ==================== 自动化断言套件 ====================
let pass = 0
let fail = 0
function ok(cond, label, extra = '') {
    if (cond) { pass++; console.log(`  \u2713 ${label}${extra ? '  ' + extra : ''}`) }
    else { fail++; console.log(`  \u2717 ${label}${extra ? '  ' + extra : ''}`) }
}
function near(a, b, eps = 1e-6) { return Math.abs(a - b) <= eps }

async function runSuite() {
    // ========== A. 参数解析（args.js） ==========
    console.log('\n[A] 参数解析（args.js）')
    {
        const {parseAppArgs} = require('./args')
        let a = parseAppArgs(['node', 'x', '--port=5216', '--dbDir=/tmp/d', '--debug'])
        ok(a.port === '5216' && a.dbDir === '/tmp/d' && a.debug === true, '--key=value 与无值参数解析')
        a = parseAppArgs(['node', 'x', '--port', '5217', '--flag'])
        ok(a.port === '5217' && a.flag === true, '--key value 形式解析')
        a = parseAppArgs(['node', 'x', '--key', '--next'])
        ok(a.key === true && a.next === true, '相邻开关不互相吞值')
        a = parseAppArgs(['node', 'x', 'plain', '--', '--=v'])
        ok(Object.keys(a).length === 0, '非开关与畸形参数被忽略')
    }

    // ========== B. 工具函数（utils.js） ==========
    console.log('\n[B] 工具函数（utils.js）')
    {
        const {normalizeAddr, getMac} = require('./utils')
        ok(normalizeAddr('192.168.1.2:5216') === 'http://192.168.1.2:5216', '裸地址补 http 头')
        ok(normalizeAddr('HTTP://Example.com') === 'HTTP://Example.com', '已有协议头保持不变')
        ok(normalizeAddr('') === '', '空地址原样返回')
        ok(typeof getMac() === 'string', 'getMac() 返回字符串', `值=${getMac()}`)
    }

    // ========== C. 主进程日志（logger.js） ==========
    console.log('\n[C] 主进程日志（logger.js）')
    {
        const ctx = require('./context')
        const savedDb = ctx.db
        const savedStream = process.stdout.write
        let consoleSilent = true
        process.stdout.write = function (chunk) {
            if (String(chunk).includes('[主程序]') || String(chunk).includes('[MAIN]')) consoleSilent = false
            return savedStream.apply(this, arguments)
        }
        try {
            ctx.db = {
                data: {traces: []},
                write: async () => { ctx.db.writeCalls = (ctx.db.writeCalls || 0) + 1 }
            }
            const logger = require('./logger')
            logger.bindDb()
            const before = ctx.db.data.traces.length
            logger.info('MAIN', '测试信息')
            logger.success('RTC', '测试成功', {port: 5216, debug: false})
            logger.warn('CURSOR', '测试警告')
            logger.error('HTTP', '测试错误', new Error('bad'))
            ok(ctx.db.data.traces.length === before + 4, 'info/success/warn/error 全部落库')
            const t = ctx.db.data.traces[0]  // unshift：最新在前
            ok(t.type === 'log-err' && /bad/.test(t.msg), 'error 级别与 Error 详情序列化正确')
            const succ = ctx.db.data.traces.find(x => x.target === '远程连接')
            ok(succ && succ.msg.includes('端口=5216') && succ.msg.includes('调试模式=关'), '模块名与详情键中文化', succ && succ.msg)
            ok(consoleSilent, '主进程日志不写 stdout')
        } finally {
            process.stdout.write = savedStream
            ctx.db = savedDb
        }
    }

    // ========== D. 渲染层日志（renderer-logger.js） ==========
    console.log('\n[D] 渲染层日志（renderer-logger.js）')
    {
        const traces = []
        let rendered = 0
        const fakeWindow = {
            ea: {addTrace: (t) => traces.push(t)},
            renderLog: () => { rendered++ }
        }
        fakeWindow.window = fakeWindow // renderer-logger 以 window 为 IIFE 实参
        vm.createContext(fakeWindow)
        vm.runInContext(fs.readFileSync(path.join(__dirname, 'renderer-logger.js'), 'utf8'), fakeWindow)
        fakeWindow.AppLog.success('RTC', '连接成功')
        fakeWindow.pushLog('UI', '兼容调用')
        ok(traces.length === 2 && traces[0].type === 'log-succ', 'AppLog 与 pushLog 共用输出链路')
        ok(traces[0].target === '远程连接', '渲染层模块名中文化')
        ok(rendered === 2, '每次写日志均触发页面刷新')
    }

    // ========== E. 数据库初始化（db.js） ==========
    console.log('\n[E] 数据库初始化（db.js）')
    {
        const fsx = require('node:fs')
        const os = require('node:os')
        const pathx = require('node:path')
        const tmp = pathx.join(os.tmpdir(), 'mwfh-test-db-' + Date.now())
        const ctx = require('./context')
        const savedDb = ctx.db
        try {
            ctx.db = await withMocks({}, () => require('./db').start({dbDir: tmp}))
            ok(fsx.existsSync(tmp), '多级目录自动创建')
            ok(Array.isArray(ctx.db.data.traces) && Array.isArray(ctx.db.data.nodes), '默认数据结构完整')
            ok(ctx.db.data.secret === '' && ctx.db.data.nodeName === '', '默认字段值正确')
            await ctx.db.write()
            ok(fsx.existsSync(pathx.join(tmp, 'db.json')), 'db.write() 生成 db.json')
        } finally {
            ctx.db = savedDb
            fsx.rmSync(tmp, {recursive: true, force: true})
        }
    }

    // ========== F. 光标显隐模块 ==========
    console.log('\n[F] 光标显隐模块（cursor.js）')
    try {
        ok(cursor.hide() === true, 'hide() 首次返回成功')
        ok(cursor.isHidden() === true, 'hide() 后 isHidden=true')
        ok(cursor.hide() === true, 'hide() 二次幂等返回成功')
        ok(cursor.isHidden() === true, '二次 hide 后状态仍为 true')
        ok(cursor.show() === true, 'show() 返回成功')
        ok(cursor.isHidden() === false, 'show() 后 isHidden=false')
        ok(cursor.show() === true, 'show() 二次幂等返回成功')
        ok(cursor.getError() === null, 'getError() 无初始化错误')
    } finally {
        if (cursor.isHidden()) cursor.show() // 兜底恢复，避免光标卡在隐藏态
    }
    ok(!cursor.isHidden(), '测试结束光标已恢复')
    {
        const cc = fs.readFileSync(path.join(__dirname, 'cursor.js'), 'utf8')
        ok(/CopyImage\(origin, 2, 0, 0, 0\)/.test(cc),
            'Windows 备份用独立副本（flags=0），非 LR_COPYRETURNORG 共享句柄')
        ok(/const andPlane = new Uint8Array\(\[0, 0, 0, 0\]\)/.test(cc),
            '透明光标 AND 掩码全 0（真正不可见，非 1x1 黑点）')
        ok(/return initError \|\| opError/.test(cc),
            'getError() 同时暴露操作错误，恢复失败可在追踪面板看到')
        ok(/function startAutoHide\(\)/.test(cc) && /function stopAutoHide\(\)/.test(cc),
            '提供 startAutoHide/stopAutoHide 动态显隐入口')
        ok(/GetLastInputInfo/.test(cc),
            'Windows 用 GetLastInputInfo 区分本地物理输入与远端注入')
        // koffi 在 func() 声明阶段解析类型名；结构体注册必须早于 GetLastInputInfo 声明，
        // 否则整个 Windows 后端初始化失败（"原生后端初始化失败" + 光标恢复失败）。
        ok(cc.indexOf("koffi.struct('LASTINPUTINFO'") <
           cc.indexOf("user32.func('bool GetLastInputInfo"),
            'LASTINPUTINFO 结构体注册早于 GetLastInputInfo 函数声明')
        // koffi 对结构体指针拒绝普通 JS 对象，必须传 Buffer 并手动读写两个 DWORD
        ok(/Buffer\.alloc\(8\)/.test(cc) && /writeUInt32LE\(8, 0\)/.test(cc) &&
           /readUInt32LE\(4\)/.test(cc),
            'LASTINPUTINFO 用 8 字节 Buffer 传递，避免 koffi 拒绝普通对象')
    }

    // F2. 动态显隐真实逻辑：mock koffi 模拟 win32，验证本地活动显示/静止隐藏
    {
        const savedPlatform = process.platform
        let tick = 100000
        let lastInput = 100000
        const fakeUser32 = {
            func: (sig) => {
                if (/GetLastInputInfo/.test(sig)) return (info) => {
                    info.writeUInt32LE(lastInput >>> 0, 4)
                    return true
                }
                if (/SetSystemCursor|CreateCursor|LoadCursorW|CopyImage|SystemParametersInfoW/.test(sig)) return () => 1
                return () => true
            }
        }
        const fakeKernel32 = {func: () => () => tick}
        const fakeKoffi = {
            load: (name) => name === 'kernel32.dll' ? fakeKernel32 : fakeUser32,
            struct: () => {}
        }
        let mc = null
        let started = false
        Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
        try {
            withMocks({koffi: fakeKoffi}, () => {
                delete require.cache[require.resolve('./cursor')]
                mc = require('./cursor')
                // ensureBackend 在 startAutoHide 内首次 require koffi，必须在 mock 作用域内触发
                lastInput = tick
                started = mc.startAutoHide()
            })
            const sleep = (ms) => new Promise(r => setTimeout(r, ms))

            // 本地刚活动：startAutoHide 不立即隐藏，等静止后再隐藏
            ok(started === true && mc.isAutoHiding() === true, '进入被控启动动态显隐')
            ok(mc.isHidden() === false, '本地正在活动时进入被控不立即隐藏（避免闪烁）')

            // 本地静止 5 秒 → 超过 3 秒阈值，一个轮询周期内隐藏
            lastInput = tick - 5000
            await sleep(280)
            ok(mc.isHidden() === true, '本地静止超过阈值后自动隐藏光标')

            // 本地再次移动 → 一个轮询周期内显示
            lastInput = tick
            await sleep(280)
            ok(mc.isHidden() === false, '本地移动鼠标后立即显示光标')

            // 退出被控：停定时器、恢复光标
            lastInput = tick - 5000
            await sleep(280)
            ok(mc.isHidden() === true, '再次静止后重新隐藏')
            ok(mc.stopAutoHide() === true && mc.isAutoHiding() === false, '退出被控停止动态显隐')
            ok(mc.isHidden() === false, '退出被控恢复光标')

            // 停止后不再自动隐藏
            await sleep(280)
            ok(mc.isHidden() === false, '动态显隐停止后不再自动隐藏')
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./cursor')]
            require('./cursor') // 恢复顶层 cursor 的模块缓存
        }
    }

    // ========== F3. 动态显隐边界与容错 ==========
    // 用 mock koffi + mock setInterval 手动驱动轮询，覆盖 F2 未触及的分支
    console.log('\n[F3] 动态显隐边界与容错（win32 mock）')
    {
        function winKoffi() {
            const state = {tick: 100000, lastInput: 100000, inputOk: true, inputThrow: false, spiOk: true}
            const user32 = {
                func: (sig) => {
                    if (/GetLastInputInfo/.test(sig)) return (info) => {
                        if (state.inputThrow) throw new Error('模拟检测异常')
                        if (!state.inputOk) return false
                        info.writeUInt32LE(state.lastInput >>> 0, 4)
                        return true
                    }
                    if (/SystemParametersInfoW/.test(sig)) return () => state.spiOk ? 1 : 0
                    if (/LoadCursorW|CopyImage|CreateCursor/.test(sig)) return () => 1
                    if (/SetSystemCursor/.test(sig)) return () => true
                    return () => 1
                }
            }
            const kernel32 = {func: () => () => state.tick >>> 0}
            return {
                state,
                koffi: {load: (n) => n === 'kernel32.dll' ? kernel32 : user32, struct: () => {}}
            }
        }

        // 严格 koffi mock：复刻真实 koffi 2.x 的两条硬规则，堵住 mock 盲区
        // 1) func() 声明时解析类型名，未注册的结构体直接抛错
        // 2) 结构体指针参数拒绝普通 JS 对象，只接受 TypedArray/Buffer
        {
            const registered = new Set()
            const calls = {structAt: -1, funcAt: -1, idleArg: null}
            let seq = 0
            const strictUser32 = {
                func: (sig) => {
                    if (/GetLastInputInfo/.test(sig)) {
                        calls.funcAt = seq++
                        if (!registered.has('LASTINPUTINFO')) {
                            throw new Error("Unknown or invalid type name 'LASTINPUTINFO'")
                        }
                        return (info) => {
                            calls.idleArg = info
                            if (!ArrayBuffer.isView(info)) {
                                throw new Error('Unexpected Object value, expected pointer')
                            }
                            info.writeUInt32LE(40000 >>> 0, 4)
                            return true
                        }
                    }
                    return () => 1
                }
            }
            const strictKernel32 = {func: () => () => 40500}
            const strictKoffi = {
                load: (n) => n === 'kernel32.dll' ? strictKernel32 : strictUser32,
                struct: (name) => { registered.add(name); calls.structAt = seq++ }
            }
            const savedPlatform = process.platform
            Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
            let smc = null
            try {
                withMocks({koffi: strictKoffi}, () => {
                    delete require.cache[require.resolve('./cursor')]
                    smc = require('./cursor')
                    ok(smc.startAutoHide() === true, '严格 koffi 下 Windows 后端初始化成功')
                    ok(calls.structAt >= 0 && calls.structAt < calls.funcAt,
                        '严格 koffi 下结构体注册先于函数声明（不会触发 Unknown type）')
                    // idleMs 走 Buffer：不抛错、返回正确空闲时长（40500-40000=500ms）
                    const idle = smc.getError() === null
                    ok(idle, '严格 koffi 下初始化无错误')
                })
            } finally {
                if (smc && smc.isAutoHiding()) smc.stopAutoHide()
                Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                delete require.cache[require.resolve('./cursor')]
                require('./cursor')
            }
            ok(calls.idleArg !== null && Buffer.isBuffer(calls.idleArg),
                'GetLastInputInfo 收到 Buffer 结构体指针（非普通对象）')
            ok(calls.idleArg && calls.idleArg.readUInt32LE(0) === 8,
                'LASTINPUTINFO.cbSize 正确写入 8')
        }

        // 在 mock 作用域内预热后端，之后用 tick() 同步驱动轮询，避免 sleep 抖动
        function autoEnv(platform, fakeKoffi) {
            const savedPlatform = process.platform
            const savedSI = global.setInterval
            const savedCI = global.clearInterval
            let cb = null, made = 0, cleared = 0
            global.setInterval = (fn) => { made++; cb = fn; return 7 }
            global.clearInterval = () => { cleared++; cb = null }
            Object.defineProperty(process, 'platform', {value: platform, configurable: true})
            let mc = null
            try {
                withMocks({koffi: fakeKoffi}, () => {
                    delete require.cache[require.resolve('./cursor')]
                    mc = require('./cursor')
                    mc.hide(); mc.show() // 首次 require koffi 发生在 hide() 内，必须在 mock 内触发
                })
            } catch (e) {
                // 预热异常也交给 close() 恢复全局状态
            }
            return {
                mc,
                tick: () => { if (cb) cb() },
                made: () => made,
                cleared: () => cleared,
                close: () => {
                    if (mc && mc.isAutoHiding()) mc.stopAutoHide()
                    global.setInterval = savedSI
                    global.clearInterval = savedCI
                    Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                    delete require.cache[require.resolve('./cursor')]
                    require('./cursor') // 恢复顶层 cursor 模块缓存
                }
            }
        }

        // 进入时本地已静止 → 立即隐藏；重复调用不重复建定时器
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            try {
                ok(e.mc.startAutoHide() === true && e.mc.isHidden() === true,
                    '进入被控时本地已静止则立即隐藏')
                ok(e.made() === 1, '首次启动仅建立一个轮询定时器')
                e.mc.startAutoHide()
                ok(e.made() === 1, 'startAutoHide 幂等：重复调用不重复建定时器')
            } finally { e.close() }
        }

        // 中间态（800ms~3000ms）保持现状，不闪烁切回
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            try {
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === true, '静止超时先进入隐藏态')
                k.state.lastInput = k.state.tick - 1500
                e.tick()
                ok(e.mc.isHidden() === true, '空闲介于两阈值之间时保持隐藏，不闪回')
                k.state.lastInput = k.state.tick
                e.tick()
                ok(e.mc.isHidden() === false, '本地活动后一个轮询周期内显示')
            } finally { e.close() }
        }

        // 检测失败按活动处理，避免光标卡在隐藏态
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            try {
                e.mc.startAutoHide()
                k.state.inputOk = false
                e.tick()
                ok(e.mc.isHidden() === false, 'GetLastInputInfo 失败视为本地活动，光标显示')
            } finally { e.close() }
        }

        // 单轮检测异常不中断定时器，下一轮恢复正常
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick
            const e = autoEnv('win32', k.koffi)
            try {
                e.mc.startAutoHide()
                k.state.inputThrow = true
                e.tick()
                ok(e.mc.isHidden() === false, '单轮检测抛异常不影响外部调用')
                k.state.inputThrow = false
                k.state.lastInput = k.state.tick - 5000
                e.tick()
                ok(e.mc.isHidden() === true, '异常后下一轮继续正常隐藏')
            } finally { e.close() }
        }

        // GetTickCount 32 位回绕：差值按无符号计算，不能误判为长时间静止
        {
            const k = winKoffi()
            k.state.tick = 50
            k.state.lastInput = 0xffffffc0 // 回绕前 64ms
            const e = autoEnv('win32', k.koffi)
            try {
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === false, 'GetTickCount 回绕后按无符号差值判断为刚活动')
            } finally { e.close() }
        }

        // 未启动时停止是安全的
        {
            const e = autoEnv('win32', winKoffi().koffi)
            try {
                ok(e.mc.stopAutoHide() === true && e.mc.isAutoHiding() === false,
                    '未启动动态显隐时 stopAutoHide 安全返回')
                ok(e.cleared() === 0, '未启动时不会误清定时器')
            } finally { e.close() }
        }

        // 远端注入刷新系统"最后输入时间"不得冒出光标（点击/按键误判根因）
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            try {
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === true, '注入前本地静止，光标隐藏')
                // 模拟注入点击：mouse_event 把系统最后输入时间刷到当前
                e.mc.noteInjectedInput()
                k.state.lastInput = k.state.tick
                e.tick()
                ok(e.mc.isHidden() === true, '注入刷新时间戳后光标仍隐藏（不误判本地活动）')
                for (let i = 0; i < 3; i++) {
                    e.mc.noteInjectedInput()
                    e.tick()
                }
                ok(e.mc.isHidden() === true, '连续注入期间光标持续隐藏')
            } finally { e.close() }
        }

        // 注入开始时本地刚活动（idle 极小）仍须隐藏 —— Windows 控 Mac 指针一直可见的根因
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick // 本地刚动过鼠标，idle≈0
            const e = autoEnv('win32', k.koffi)
            try {
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === false, '进入被控瞬间本地刚活动，不立即隐藏（避免闪烁）')
                e.mc.noteInjectedInput()
                ok(e.mc.isHidden() === true, '首个远端注入事件立即隐藏光标，不受刚活动的小 idle 影响')
                k.state.lastInput = k.state.tick // 模拟注入把系统时间戳刷成"刚活动"
                for (let i = 0; i < 5; i++) {
                    e.mc.noteInjectedInput()
                    e.tick()
                }
                ok(e.mc.isHidden() === true, '持续注入期间始终保持隐藏，不再冻结小基准误判为本地活动')
            } finally { e.close() }
        }

        // macOS 系统会在 CGEventPost 后自动显示光标，hidden 标志不可信：
        // forceHide 与每次注入都必须真正调用 CGDisplayHideCursor，且不能依赖 autoTimer。
        {
            const state = {hideCalls: 0, showCalls: 0, idleSec: 10}
            const macKoffi = {
                load: () => ({
                    func: (sig) => {
                        if (/CGDisplayHideCursor/.test(sig)) return () => { state.hideCalls++ }
                        if (/CGDisplayShowCursor/.test(sig)) return () => { state.showCalls++ }
                        if (/CGGetOnlineDisplayList/.test(sig)) return (max, ids, count) => {
                            ids[0] = 1; count[0] = 1; return 0
                        }
                        if (/CGMainDisplayID/.test(sig)) return () => 1
                        if (/CGEventSourceSecondsSinceLastEventType/.test(sig)) return () => state.idleSec
                        return () => 0
                    }
                }),
                struct: () => {}
            }
            const e = autoEnv('darwin', macKoffi)
            try {
                state.hideCalls = 0
                ok(e.mc.hide() === true && state.hideCalls === 1, 'macOS hide 调用 CGDisplayHideCursor')
                ok(e.mc.hide() === true && state.hideCalls === 1, 'hidden=true 时普通 hide 幂等跳过底层')
                ok(e.mc.forceHide() === true && state.hideCalls === 2,
                    'forceHide 绕过 hidden 标志，真正重隐一次')
                const beforeInject = state.hideCalls
                e.mc.noteInjectedInput()
                ok(state.hideCalls > beforeInject,
                    '每次远端注入都强制重隐（macOS 自动显示光标后不会一直露出）')
                ok(e.mc.isAutoHiding() === false && e.mc.isHidden() === true,
                    '未启动动态显隐时注入也能隐藏（不依赖 autoTimer）')
            } finally { e.close() }
        }

        // 注入停止 600ms 后恢复真实检测：本地物理移动应显示（本地可随时接管）
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            const savedNow = Date.now
            let fakeNow = 100000
            Date.now = () => fakeNow
            try {
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === true, '注入前静止已隐藏')
                e.mc.noteInjectedInput()
                fakeNow += 700 // 超过 600ms 抑制窗口
                k.state.lastInput = k.state.tick // 本地物理移动
                e.tick()
                ok(e.mc.isHidden() === false, '注入停止且本地物理移动后恢复显示，可随时接管')
            } finally {
                Date.now = savedNow
                e.close()
            }
        }

        // 注入刷新了系统空闲时间：抑制窗口过后不得把"距上次注入的时间"误判为本地活动
        {
            const k = winKoffi()
            const e = autoEnv('win32', k.koffi)
            const savedNow = Date.now
            let fakeNow = 100000
            Date.now = () => fakeNow
            try {
                k.state.lastInput = k.state.tick - 5000
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === true, '进入被控且本地静止时已隐藏')
                e.mc.noteInjectedInput()
                // 注入已播放：系统"最后输入时间"刷新到当前，反推基准 = 100000
                k.state.lastInput = k.state.tick
                e.mc.markInjectedAt()
                // 注入停止 700ms：系统 idleMs 被注入重置为 700ms
                fakeNow += 700
                k.state.lastInput = k.state.tick - 700
                e.tick()
                ok(e.mc.isHidden() === true,
                    '注入停止后 idleMs=700ms 不再误判本地活动，光标不自动冒出')
                // 注入停止 3.7 秒，本地仍无物理输入
                fakeNow += 3000
                k.state.lastInput = k.state.tick - 3700
                e.tick()
                ok(e.mc.isHidden() === true, '注入后长期无本地输入仍保持隐藏')
                // 本地真实动鼠标：最后输入时刻明显晚于最后注入时刻
                fakeNow += 3000
                k.state.lastInput = k.state.tick - 100
                e.tick()
                ok(e.mc.isHidden() === false, '本地物理输入晚于注入时刻，仍能显示接管')
            } finally {
                Date.now = savedNow
                e.close()
            }
        }

        // 本地物理接管后必须保留注入基准：清掉 lastInjectAt 会让后续每次注入
        // 都被误判为本地活动，光标再也隐藏不了（上一轮修复引入的根因）
        {
            const src = fs.readFileSync(path.join(__dirname, 'cursor.js'), 'utf8')
            const showSeg = src.slice(src.indexOf('function show()'),
                src.indexOf('function noteInjectedInput()'))
            ok(!/resetInjectState\(\)/.test(showSeg),
                'show() 不清空 lastInjectAt，保留区分注入与本地物理输入的唯一基准')
            ok(/INJECT_IDLE_TOLERANCE = 300/.test(src),
                '注入时刻由系统时间戳反推，容差收敛到 300ms 避免吞掉本地接管')
        }
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            const savedNow = Date.now
            let fakeNow = 100000
            Date.now = () => fakeNow
            try {
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === true, '本地接管前处于隐藏态')
                e.mc.noteInjectedInput() // lastInjectAt=100000，抑制至 100600
                fakeNow = 100100
                ok(e.mc.show() === true && e.mc.isHidden() === false,
                    '本地物理接管立即显示光标')
                fakeNow = 100700
                k.state.lastInput = k.state.tick - 600
                e.mc.noteInjectedInput()
                e.tick()
                ok(e.mc.isHidden() === true, '本地接管后远端再次注入立即重新隐藏')
                fakeNow = 103800
                k.state.lastInput = k.state.tick - 3100
                e.tick()
                ok(e.mc.isHidden() === true, '本地接管后静止 3 秒仍保持隐藏')
            } finally {
                Date.now = savedNow
                e.close()
            }
        }

        // 断开再控制：二次会话不得继承上次注入抑制，否则本地活动被误判为静止
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick // 本地刚动过鼠标
            const e = autoEnv('win32', k.koffi)
            const savedNow = Date.now
            let fakeNow = 100000
            Date.now = () => fakeNow
            try {
                e.mc.startAutoHide()
                e.mc.noteInjectedInput()
                fakeNow = 100100
                e.mc.stopAutoHide()
                ok(e.mc.startAutoHide() === true, '断开后重新进入被控')
                ok(e.mc.isHidden() === false,
                    '二次会话不继承旧注入基准，本地正在活动时不会被误隐藏')
                fakeNow = 103300
                k.state.lastInput = k.state.tick - 3100
                e.tick()
                ok(e.mc.isHidden() === true, '二次会话本地静止后仍能重新隐藏')
            } finally {
                Date.now = savedNow
                e.close()
            }
        }

        // 注入基准取系统实际记录的最后输入时刻：事件投递滞后不吞掉本地接管
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            const savedNow = Date.now
            let fakeNow = 100000
            Date.now = () => fakeNow
            try {
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === true, '进入被控静止后已隐藏')
                e.mc.noteInjectedInput()
                // 事件刚播放，系统时间戳仍滞后 200ms（注入前 idle=5000）
                k.state.lastInput = k.state.tick - 200
                e.mc.markInjectedAt() // 基准 = 100000 - 200 = 99800
                fakeNow = 100700
                k.state.lastInput = k.state.tick - 550 // 本地输入系统时刻 100150
                e.tick()
                ok(e.mc.isHidden() === false,
                    '系统时间戳反推基准，轻微滞后的本地物理输入立即显示指针')
            } finally {
                Date.now = savedNow
                e.close()
            }
        }

        // macOS Dock / 菜单栏属于系统 UI，会把光标自动显示：隐藏态在中间态也要重隐
        {
            const state = {hideCalls: 0, showCalls: 0, idleSec: 10}
            const macKoffi = {
                load: () => ({
                    func: (sig) => {
                        if (/CGDisplayHideCursor/.test(sig)) return () => { state.hideCalls++ }
                        if (/CGDisplayShowCursor/.test(sig)) return () => { state.showCalls++ }
                        if (/CGGetOnlineDisplayList/.test(sig)) return (max, ids, count) => {
                            ids[0] = 1; count[0] = 1; return 0
                        }
                        if (/CGMainDisplayID/.test(sig)) return () => 1
                        if (/CGEventSourceSecondsSinceLastEventType/.test(sig)) return () => state.idleSec
                        return () => 0
                    }
                }),
                struct: () => {}
            }
            const e = autoEnv('darwin', macKoffi)
            try {
                ok(e.mc.startAutoHide() === true && e.mc.isHidden() === true,
                    'macOS 进入被控静止后隐藏')
                state.idleSec = 1.5 // 鼠标经过 Dock，系统自动显示；idle 落在中间态
                state.hideCalls = 0
                e.tick()
                ok(e.mc.isHidden() === true && state.hideCalls > 0,
                    '中间态隐藏态持续调用 CGDisplayHideCursor，离开 Dock 后不露指针')
                state.idleSec = 0.2 // 本地物理操作
                e.tick()
                ok(e.mc.isHidden() === false && state.showCalls > 0,
                    '本地物理操作立即显示指针，不被 Dock 重隐逻辑吞掉')
            } finally { e.close() }
        }

        // 心跳不刷新注入时刻：仅心跳保活时不应改变本地活动判定
        {
            const rtccode = fs.readFileSync(path.join(__dirname, 'webrtc.js'), 'utf8')
            const seg = rtccode.slice(rtccode.indexOf('function heartbeatConsume'))
            ok(!/noteInjectedInput/.test(seg),
                '心跳消费不调用注入抑制，避免把心跳间隔误当远端操作')
        }
    }

    // ========== F7. IPC 注入前记录空闲基准 ==========
    console.log('\n[F7] IPC 注入前基准记录')
    {
        const sysCode = fs.readFileSync(path.join(__dirname, 'ipc/system-ipc.js'), 'utf8')
        const seg = sysCode.slice(sysCode.indexOf("ipcMain.on('monitorInput'"))
        ok(/cursor\.noteInjectedInput\(\)[\s\S]{0,80}input\.playInput/.test(seg),
            '每次注入前先记录空闲基准，再播放输入事件')
        ok(/input\.playInput\(evt\)[\s\S]{0,400}?cursor\.forceHide\(\)/.test(seg),
            '注入后再次强制重隐，覆盖 macOS CGEventPost 自动显示光标（隐藏不再只生效一小会）')
        ok(/cursor\.forceHide\(\)[\s\S]{0,200}?cursor\.markInjectedAt\(\)/.test(seg),
            '注入完成后反推系统最后输入时刻，本地物理操作不再被误判为注入（指针该显示就显示）')
    }

    // ========== F4. Windows 恢复 OR 判定与三重兜底 ==========
    console.log('\n[F4] 恢复判定与兜底（win32 mock）')
    {
        // cfg.cursorResult(id, 调用序号) 可区分备份恢复（前 13 次）与默认光标重建（其后）。
        function makeRestoreEnv(cfg) {
            const state = {
                spiCalls: [],
                spiOk: cfg.spiOk !== false,
                spiBroadcastOk: cfg.spiBroadcastOk !== false,
                setCursorCalls: 0
            }
            const user32 = {
                func: (sig) => {
                    if (/SystemParametersInfoW/.test(sig)) return (action, param, pv, flags) => {
                        state.spiCalls.push(flags)
                        return flags === 0 ? (state.spiOk ? 1 : 0) : (state.spiBroadcastOk ? 1 : 0)
                    }
                    if (/SetSystemCursor/.test(sig)) return (handle, id) => {
                        state.setCursorCalls++
                        return typeof cfg.cursorResult === 'function'
                            ? cfg.cursorResult(id, state.setCursorCalls, state) : true
                    }
                    if (/LoadCursorW|CopyImage|CreateCursor/.test(sig)) return () => 1
                    return () => 1
                }
            }
            const savedPlatform = process.platform
            Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
            let mc = null
            let hiddenOk = false
            withMocks({koffi: {load: () => user32, struct: () => {}}}, () => {
                delete require.cache[require.resolve('./cursor')]
                mc = require('./cursor')
                // ensureBackend 在 hide() 内首次 require koffi，必须在 mock 作用域内触发
                hiddenOk = mc.hide()
            })
            return {
                state, cfg, mc, hiddenOk,
                close() {
                    if (mc && mc.isAutoHiding()) mc.stopAutoHide()
                    Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                    delete require.cache[require.resolve('./cursor')]
                    require('./cursor')
                }
            }
        }

        // 用户实际报错场景：13/13 备份恢复成功，但 SPI 写注册表失败 —— 不得再误报
        {
            const e = makeRestoreEnv({spiOk: false, spiBroadcastOk: false})
            try {
                ok(e.hiddenOk === true, '隐藏阶段不受方案重载配置影响')
                const before = e.state.setCursorCalls
                ok(e.mc.show() === true, '13/13 备份恢复成功时，方案重载失败不再误报恢复失败')
                ok(e.mc.getError() === null, 'getError 清空，不再出现"备份句柄失效或方案重载失败"')
                ok(e.state.setCursorCalls - before === 13, '13 个备份句柄全部逐个恢复')
                ok(e.state.spiCalls.length === 2 && e.state.spiCalls.every(f => !(f & 0x01)),
                    'SPI 重载不写注册表（flags 不含 SPIF_UPDATEINIFILE）')
                ok(e.state.spiCalls[0] === 0x02 && e.state.spiCalls[1] === 0,
                    '广播失败后用 flags=0 裸重载兜底')
            } finally { e.close() }
        }

        // 备份句柄全部失效：广播重载失败、裸重载成功即恢复
        {
            const e = makeRestoreEnv({
                cursorResult: (id, n) => n <= 13 ? true : false,
                spiBroadcastOk: false, spiOk: true
            })
            try {
                ok(e.mc.show() === true, '备份句柄全部失效时，裸重载兜底成功即恢复')
            } finally { e.close() }
        }

        // 备份部分失效 + 方案重载失败：默认光标重建补齐失败项
        {
            const e = makeRestoreEnv({
                spiOk: false, spiBroadcastOk: false,
                cursorResult: (id, n) => n <= 13 ? true : (n <= 26 ? (id % 2 === 0) : true)
            })
            try {
                ok(e.mc.show() === true, '失败项被默认光标重建补齐后视为恢复成功')
                ok(e.state.setCursorCalls > 13, '重建阶段再次调用 SetSystemCursor 写回默认光标')
            } finally { e.close() }
        }

        // 三重兜底全失败才报错，且错误信息区分阶段；失败后仍可重试
        {
            const e = makeRestoreEnv({
                cursorResult: (id, n) => n <= 13 ? true : false,
                spiOk: false, spiBroadcastOk: false
            })
            try {
                ok(e.mc.show() === false, '备份、方案重载、默认光标重建全失败时 show 如实返回 false')
                const err = e.mc.getError() || ''
                ok(/备份恢复 0\/13/.test(err) && /默认光标重建 0\/13/.test(err),
                    '错误信息给出各阶段具体数量，不再笼统归咎备份句柄', err)
                ok(e.mc.isHidden() === false, '恢复失败也清空隐藏状态，避免后续 hide 被幂等挡住')
                e.cfg.cursorResult = () => true
                e.state.spiOk = true
                e.state.spiBroadcastOk = true
                ok(e.mc.show() === true, '上次失败后 hidden=false 仍会重试恢复，不早退')
                ok(e.mc.getError() === null, '重试成功后错误清空')
            } finally { e.close() }
        }

        // 幂等：无待恢复状态且上次成功时不重复广播系统设置变更
        {
            const e = makeRestoreEnv({})
            try {
                ok(e.mc.show() === true, '正常恢复成功')
                const calls = e.state.spiCalls.length
                ok(e.mc.show() === true && e.state.spiCalls.length === calls,
                    '重复 show 不广播系统设置变更')
            } finally { e.close() }
        }
    }

    // ========== F5. macOS 空闲检测只取物理 HID 输入 ==========
    console.log('\n[F5] macOS HID 空闲检测参数')
    {
        let hidArgs = null
        const cg = {
            func: (sig) => {
                if (/CGEventSourceSecondsSinceLastEventType/.test(sig))
                    return (a, b) => { hidArgs = [a, b]; return 5 }
                if (/CGGetOnlineDisplayList/.test(sig)) return (max, ids, cnt) => { cnt[0] = 0; return -1 }
                return () => 1
            }
        }
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
        let mc = null
        try {
            withMocks({koffi: {load: () => cg, struct: () => {}}}, () => {
                delete require.cache[require.resolve('./cursor')]
                mc = require('./cursor')
                mc.startAutoHide()
            })
            ok(hidArgs !== null && hidArgs[0] === 1 && hidArgs[1] === 0x7fffffff,
                'macOS 空闲检测用 HID 系统状态(1) + 任意事件(0x7fffffff)，排除注入事件')
            ok(mc.isHidden() === true, 'macOS 物理空闲 5 秒进入被控立即隐藏')
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./cursor')]
            require('./cursor')
        }
    }

    // ========== F8. macOS 点击/滚轮事件坐标跟随当前光标（不再钉死左上角） ==========
    console.log('\n[F8] macOS 鼠标事件坐标')
    {
        const state = {pos: {x: 0, y: 0}, mouseLocs: [], posts: 0, eventReads: 0}
        const cg = {
            func: (sig) => {
                if (/CGWarpMouseCursorPosition/.test(sig))
                    return (p) => { state.pos = {x: p.x, y: p.y}; return 0 }
                if (/CGEventCreateMouseEvent/.test(sig))
                    return (src, type, loc, btn) => {
                        state.mouseLocs.push({x: loc.x, y: loc.y, type, btn})
                        return {event: 'mouse'}
                    }
                if (/CGEventCreateKeyboardEvent/.test(sig)) return () => ({event: 'key'})
                // 事件位置故意返回过期值 (1,1)：正确实现不应读取它，
                // 点击/滚轮必须用 warp 时同步写入的 lastPos
                if (/CGEventCreate\(/.test(sig)) return () => { state.eventReads++; return {event: 'empty'} }
                if (/CGEventGetLocation/.test(sig))
                    return () => { state.eventReads++; return {x: 1, y: 1} }
                if (/CGEventSetIntegerValueField/.test(sig)) return () => {}
                if (/CGEventPost/.test(sig)) return () => { state.posts++ }
                return () => 1
            }
        }
        const cf = {func: () => () => {}}
        const fakeKoffi = {
            load: (name) => name === 'CoreFoundation' ? cf : cg,
            struct: () => {}
        }
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
        try {
            // createBackend() 在构造 InputPlayer 时才 require('koffi')，mock 必须覆盖构造与 play
            withMocks({
                'electron': {screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}, scaleFactor: 1})}},
                koffi: fakeKoffi
            }, () => {
                delete require.cache[require.resolve('./input')]
                const IP = require('./input').InputPlayer
                const p = new IP()
                // 先移动到目标点，再点击：点击事件坐标必须等于移动后的光标位置
                p.play({t: 'move', qx: 32768, qy: 21845}) // → (960, 360)
                ok(state.pos.x === 960 && state.pos.y === 360, 'macOS 后端 warp 到目标像素位置',
                    JSON.stringify(state.pos))
                p.play({t: 'down', b: 0})
                ok(state.mouseLocs.length === 1 && state.mouseLocs[0].x === 960 && state.mouseLocs[0].y === 360,
                    'macOS 点击事件坐标跟随当前光标，不再钉在 (0,0)', JSON.stringify(state.mouseLocs[0]))
                p.play({t: 'up', b: 0})
                ok(state.mouseLocs.length === 2 && state.mouseLocs[1].x === 960 && state.mouseLocs[1].y === 360,
                    'macOS 抬起事件坐标同样跟随当前光标')
                // 滚轮事件也必须用当前光标位置，否则滚的是左上角窗口
                p.play({t: 'wheel', dy: 120})
                ok(state.mouseLocs.length === 3 && state.mouseLocs[2].x === 960 && state.mouseLocs[2].y === 360,
                    'macOS 滚轮事件坐标跟随当前光标，不再滚到左上角', JSON.stringify(state.mouseLocs[2]))
                ok(state.posts === 3, '三个鼠标事件全部投递到系统', `posts=${state.posts}`)
                ok(state.eventReads === 0,
                    '点击/滚轮坐标取自 warp 目标，不读可能过期的事件位置', `eventReads=${state.eventReads}`)
                p.destroy()
            })
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./input')]
        }
    }

    // ========== F9. macOS warp 失败必须可见 ==========
    console.log('\n[F9] macOS 光标定位失败可见性')
    {
        const savedPlatform = process.platform
        const logCalls = []
        const fakeLogger = {
            error: (...a) => logCalls.push(a),
            debug: () => {}, info: () => {}, success: () => {}, warn: () => {}
        }
        const cg = {
            func: (sig) => {
                if (/CGWarpMouseCursorPosition/.test(sig)) return () => -1 // 模拟无辅助功能权限
                if (/CGEventCreateMouseEvent/.test(sig)) return () => ({event: 'mouse'})
                if (/CGEventCreateKeyboardEvent/.test(sig)) return () => ({event: 'key'})
                if (/CGEventSetIntegerValueField/.test(sig)) return () => {}
                if (/CGEventPost/.test(sig)) return () => {}
                return () => 1
            }
        }
        const fakeKoffi = {
            load: (name) => name === 'CoreFoundation' ? {func: () => () => {}} : cg,
            struct: () => {}
        }
        Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
        try {
            withMocks({
                'electron': {screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}, scaleFactor: 1})}},
                koffi: fakeKoffi,
                './logger': fakeLogger
            }, () => {
                delete require.cache[require.resolve('./input')]
                const IP = require('./input').InputPlayer
                const p = new IP()
                ok(p.play({t: 'move', qx: 32768, qy: 21845}) === true,
                    'warp 失败不阻断播放流程，后续事件仍可注入')
                for (let i = 0; i < 10; i++) p.play({t: 'move', qx: 100 + i, qy: 200})
                ok(logCalls.length >= 1, 'warp 失败写入日志，追踪面板能看到定位失败')
                ok(logCalls[0][0] === 'INPUT' && /光标定位失败/.test(logCalls[0][1]),
                    '错误分类为 INPUT，原因明确指向光标定位', JSON.stringify(logCalls[0] && logCalls[0][1]))
                ok(logCalls.filter(c => /光标定位失败/.test(c[1])).length === 1,
                    '连续失败只记一次，不刷屏')
                p.destroy()
            })
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./input')]
        }
    }

    // ========== F6. Linux 缺少 XScreenSaver 时保持显示 ==========
    console.log('\n[F6] Linux XScreenSaver 缺失回退')
    {
        const x11 = {
            func: (sig) => {
                if (/XOpenDisplay/.test(sig)) return () => ({})
                if (/XDefaultRootWindow/.test(sig)) return () => 1
                if (/XFlush/.test(sig)) return () => 1
                if (/XFixesHideCursor|XFixesShowCursor/.test(sig)) return () => 1
                return () => 1
            }
        }
        const fakeKoffi = {
            load: (n) => { if (n === 'libXss.so.1') throw new Error('模拟缺少 libXss'); return x11 },
            struct: () => {}
        }
        const savedPlatform = process.platform
        const savedSI = global.setInterval
        Object.defineProperty(process, 'platform', {value: 'linux', configurable: true})
        let cb = null
        global.setInterval = (fn) => { cb = fn; return 9 }
        let mc = null
        try {
            withMocks({koffi: fakeKoffi}, () => {
                delete require.cache[require.resolve('./cursor')]
                mc = require('./cursor')
                mc.startAutoHide()
            })
            ok(mc.isAutoHiding() === true, 'libXss 缺失时动态显隐仍可启动')
            ok(mc.isHidden() === false, '空闲时间不可用时保持显示，不卡隐藏态')
            if (cb) cb()
            ok(mc.isHidden() === false, '轮询中空闲时间恒为 0，不会自动隐藏')
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            global.setInterval = savedSI
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./cursor')]
            require('./cursor')
        }
    }

    // ========== F10. 注入器未就绪懒启动（第二次控制失效） ==========
    console.log('\n[F10] 注入器未就绪懒启动（第二次控制）')
    {
        // 第二次控制时上一轮 stopInput 的异步收尾把 player 清掉，
        // 收到真实鼠标事件必须自动重建，不能再静默丢弃。
        // 用 logger 记录 success/error 次数验证重建真实发生。
        const logRecords = []
        const fakeLogger = {
            success: (scope, msg) => logRecords.push(['success', scope, msg]),
            info: () => {}, warn: () => {}, error: (scope, msg) => logRecords.push(['error', scope, msg]),
            debug: () => {}
        }
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'linux', configurable: true})
        let inp = null
        try {
            withMocks({
                'electron': {screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}, scaleFactor: 1})}},
                koffi: {load: () => ({func: () => () => 1}), struct: () => {}},
                './logger': fakeLogger
            }, () => {
                delete require.cache[require.resolve('./input')]
                inp = require('./input')
                // 未就绪时收到事件：懒启动应真实构造并写成功日志
                inp.playInput({t: 'down', b: 0, qx: 32768, qy: 21845, s: 1})
                const readyLogs = logRecords.filter(r => r[0] === 'success' && /键鼠注入已就绪/.test(r[2]))
                ok(readyLogs.length === 1,
                    '未就绪时收到事件自动重建注入器（第二次控制不再失效）',
                    JSON.stringify(logRecords.map(r => r[2])))
                // 再次收到事件不应重复重建
                inp.playInput({t: 'up', b: 0, s: 2})
                ok(readyLogs.length === 1, '注入器就绪后复用，不重复构造')

                // 销毁后下一轮事件再次懒启动
                inp.destroy()
                inp.playInput({t: 'move', qx: 100, qy: 100, s: 3})
                ok(logRecords.filter(r => r[0] === 'success' && /键鼠注入已就绪/.test(r[2])).length === 2,
                    '销毁后新一轮事件仍能懒启动（多次断开重连可用）')
            })
        } finally {
            if (inp) inp.destroy()
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./input')]
        }
    }

    // ========== F11. 严格 koffi：同名结构体只注册一次（第二次控制） ==========
    console.log('\n[F11] koffi 结构体重复注册防护')
    {
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
        try {
            const registered = []
            // 严格复刻真实 koffi：同名 struct 重复定义直接抛错。
            // 旧实现每次 start() 都注册 CGPoint，第二次控制必然在这里失败。
            const strictKoffi = {
                load: () => ({func: () => () => 1}),
                struct: (name) => {
                    if (registered.includes(name)) {
                        throw new Error(`Type '${name}' is already defined`)
                    }
                    registered.push(name)
                }
            }
            withMocks({
                'electron': {screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}, scaleFactor: 1})}},
                koffi: strictKoffi,
                './logger': {error(){}, success(){}, info(){}, warn(){}, debug(){}}
            }, () => {
                delete require.cache[require.resolve('./input')]
                const IP = require('./input').InputPlayer
                const p1 = new IP()
                p1.destroy()
                // 销毁后重建：正确实现应沿用首次的注册结果，不再碰 CGPoint
                const p2 = new IP()
                ok(!!p2, '第二次构造 macOS 后端不再因 CGPoint 重复注册而失败')
                ok(registered.filter(n => n === 'CGPoint').length === 1,
                    'CGPoint 在进程内只注册一次', JSON.stringify(registered))
                p2.destroy()
            })
            const curCode = fs.readFileSync(path.join(__dirname, 'cursor.js'), 'utf8')
            ok(/function defineStruct[\s\S]{0,300}?registeredStructs\.has\(name\)/.test(curCode),
                '光标后端结构体注册带进程级去重，重建不抛重复定义错误')
            ok(/defineStruct\('LASTINPUTINFO'/.test(curCode) &&
                /defineStruct\('XScreenSaverInfo'/.test(curCode),
                'Windows / Linux 结构体注册统一走去重封装')
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./input')]
        }
    }

    // B. 被控端量化→像素映射（input.js 真实模块）
    console.log('\n[G] 被控端坐标映射（input.js）')
    const positions = []
    const events = []
    let InputPlayer, QMAX, wheelSteps
    withMocks({'electron': {screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}, scaleFactor: 1})}}}, () => {
        delete require.cache[require.resolve('./input')]
        const mod = require('./input')
        InputPlayer = mod.InputPlayer
        QMAX = mod.QMAX
        wheelSteps = mod.wheelSteps
    })
    const fakeBackend = {
        move: (x, y) => positions.push({x, y}),
        button: (b, down) => events.push([down ? 'down' : 'up', b]),
        wheel: (dy) => events.push(['wheel', dy]),
        key: (code, down) => {
            if (code === 'NotARealKey') return false
            events.push([down ? 'kd' : 'ku', code])
            return true
        }
    }
    const player = new InputPlayer(fakeBackend)
    const q = (v) => Math.round(v * QMAX)
    const last = () => positions[positions.length - 1]
    const runMove = (qx, qy) => player.play({t: 'move', qx, qy})

    runMove(q(0), q(0))
    ok(last().x === 0 && last().y === 0, '(0,0) → (0,0)', JSON.stringify(last()))
    runMove(q(0.5), q(0.5))
    ok(last().x === 960 && last().y === 540, '(0.5,0.5) → (960,540)', JSON.stringify(last()))
    runMove(q(0.25), q(0.75))
    ok(last().x === 480 && last().y === 810, '(0.25,0.75) → (480,810)', JSON.stringify(last()))
    runMove(QMAX, QMAX)
    ok(last().x === 1919 && last().y === 1079, '满量程 → 边界 clamp (1919,1079)', JSON.stringify(last()))
    runMove(q(-0.1), q(1.2))
    ok(last().x === 0 && last().y === 1079, '超界 clamp 到 [0,1919]/[0,1079]', JSON.stringify(last()))
    player.play({t: 'down', b: 0, qx: q(0.5), qy: q(0.5), s: 200})
    const upBefore = events.filter(e => e[0] === 'up').length
    player.play({t: 'releaseAll', s: 199})
    ok(events.filter(e => e[0] === 'up').length === upBefore + 1,
        'releaseAll 即使序号重复也强制释放按键', `释放数=${events.filter(e => e[0] === 'up').length - upBefore}`)
    const before = positions.length
    runMove(q(0.1), q(0.1))
    runMove(q(0.9), q(0.9))
    ok(positions.length - before === 2, '两次 move 恰好两次定位（无插值队列）', `新增${positions.length - before}次`)
    ok(last().x === 1728 && last().y === 972, '末次 move 直达末位置（无平滑残留）', JSON.stringify(last()))

    // 键鼠事件映射
    player.play({t: 'down', b: 0, qx: q(0.5), qy: q(0.5)})
    ok(events.some(e => e[0] === 'down' && e[1] === 0), '鼠标左键按下映射为按钮 0')
    player.play({t: 'up', b: 2, qx: q(0.5), qy: q(0.5)})
    ok(events.some(e => e[0] === 'up' && e[1] === 2), '鼠标右键抬起映射为按钮 2')
    player.play({t: 'wheel', dy: 200})
    ok(events.some(e => e[0] === 'wheel' && e[1] === 200), 'wheel 事件 deltaY 原样传入后端')
    player.play({t: 'wheel', dy: -200})
    ok(events.some(e => e[0] === 'wheel' && e[1] === -200), '反向 wheel 事件 deltaY 传入正确')

    // 真实方向换算：三端 backend 共用的 wheelSteps（此前内嵌未被测试覆盖）
    ok(wheelSteps(120) === -3 && wheelSteps(-120) === 3, '浏览器向下滚→系统负向（向上取反），向上滚→正向')
    ok(wheelSteps(40) === -1 && wheelSteps(-40) === 1, '单格滚轮方向正确')
    ok(wheelSteps(10) === 0 && wheelSteps(-10) === 0, '微小滚轮抖动被忽略')
    ok(wheelSteps(9999) === -3 && wheelSteps(-9999) === 3, '大幅滚动限幅三格')
    ok(wheelSteps(NaN) === 0 && wheelSteps(undefined) === 0, '非法 deltaY 安全返回 0')
    player.play({t: 'kd', c: 'KeyA'})
    ok(events.some(e => e[0] === 'kd' && e[1] === 'KeyA'), '键盘按下传递物理键码')
    player.play({t: 'ku', c: 'Escape'})
    ok(events.some(e => e[0] === 'ku' && e[1] === 'Escape'), '键盘抬起传递物理键码')
    const evBefore = events.length
    player.play({t: 'kd', c: 'NotARealKey'})
    ok(events.length === evBefore, '未知键码被忽略不注入')
    player.play({t: 'screen'})
    player.play(null)
    ok(true, 'screen 与空事件不抛异常')

    // 序号去重：乱序/重复事件被丢弃，位置不回退
    const seqBefore = positions.length
    player.play({t: 'move', qx: q(0.1), qy: q(0.1), s: 300})
    player.play({t: 'move', qx: q(0.9), qy: q(0.9), s: 299})
    player.play({t: 'move', qx: q(0.9), qy: q(0.9), s: 300})
    ok(positions.length - seqBefore === 1 && last().x === Math.round(q(0.1) * 1920 / QMAX),
        '重复与乱序序号被丢弃，位置不回退', `新增${positions.length - seqBefore}次，x=${last().x}`)

    // 跨通道乱序回归（Mac 控 Windows「开始能操作、之后完全失效」根因）：
    // move 走无序不可靠通道，down/up/kd/ku 走可靠有序通道，两条通道序号共用但到达顺序不保证。
    // 高频移动先把 lastSeq 推高后，在途的控制事件不能因序号较小被丢弃。
    {
        const crossPos = []
        const crossEv = []
        const crossP = new InputPlayer({
            move: (x, y) => crossPos.push({x, y}),
            button: (b, d) => crossEv.push([d ? 'down' : 'up', b]),
            wheel: (dy) => crossEv.push(['wheel', dy]),
            key: (c, d) => { crossEv.push([d ? 'kd' : 'ku', c]); return true }
        })
        // Move 通道先到一大批高序号移动
        crossP.play({t: 'move', qx: q(0.8), qy: q(0.8), s: 500})
        crossP.play({t: 'move', qx: q(0.9), qy: q(0.9), s: 501})
        // 可靠通道在途的低序号控制事件（被高序号 move 抢先）
        crossP.play({t: 'down', b: 0, qx: q(0.3), qy: q(0.3), s: 498})
        crossP.play({t: 'up', b: 0, qx: q(0.3), qy: q(0.3), s: 499})
        crossP.play({t: 'kd', c: 'KeyA', s: 496})
        crossP.play({t: 'ku', c: 'KeyA', s: 497})
        ok(crossEv.some(e => e[0] === 'down' && e[1] === 0) &&
           crossEv.some(e => e[0] === 'up' && e[1] === 0),
            '高序号移动先到后，可靠通道点击仍被播放（不再被误判过期）', JSON.stringify(crossEv))
        ok(crossEv.some(e => e[0] === 'kd' && e[1] === 'KeyA') &&
           crossEv.some(e => e[0] === 'ku' && e[1] === 'KeyA'),
            '高序号移动先到后，可靠通道键盘仍被播放', JSON.stringify(crossEv))
        // 控制事件只允许推进序号上限，后到的旧 move 仍被挡住，光标不回退
        const posCount = crossPos.length
        crossP.play({t: 'move', qx: q(0.1), qy: q(0.1), s: 499})
        ok(crossPos.length === posCount,
            '过期移动事件仍被丢弃（控制事件推进序号上限，位置不回退）',
            `新增${crossPos.length - posCount}次`)
        crossP.destroy()
    }

    // Windows 150% 缩放：后端提供物理像素尺寸时必须优先采用，避免 SetCursorPos 按比例偏移
    {
        const winPos = []
        const winBackend = {
            screenSize: () => ({width: 2560, height: 1440}),
            move: (x, y) => winPos.push({x, y}),
            button: () => {}, wheel: () => {}, key: () => true
        }
        const p = new InputPlayer(winBackend, {size: {width: 1707, height: 960}, scaleFactor: 1.5})
        p.play({t: 'move', qx: q(0.5), qy: q(0.5)})
        ok(winPos[0].x === 1280 && winPos[0].y === 720,
            'Windows 150% 缩放按物理像素映射（2560x1440 中点=1280,720）',
            JSON.stringify(winPos[0]))
        p.destroy()
    }
    // macOS Retina：CGWarpMouseCursorPosition 用逻辑点，不能乘 scaleFactor；
    // 屏幕物理尺寸大于对端不会造成坐标错位（量化坐标按画面比例映射到逻辑点）
    {
        const macPos = []
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
        try {
            const macBackend = {
                move: (x, y) => macPos.push({x, y}),
                button: () => {}, wheel: () => {}, key: () => true
            }
            const pm = new InputPlayer(macBackend, {size: {width: 1512, height: 982}, scaleFactor: 2})
            pm.play({t: 'move', qx: q(0.5), qy: q(0.5)})
            ok(macPos[0].x === 756 && macPos[0].y === 491,
                'macOS Retina 用逻辑点映射（1512x982 中点=756,491，不乘 scaleFactor）',
                JSON.stringify(macPos[0]))
            pm.destroy()
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
        }
    }

    // 后端无 screenSize 时按平台 scaleFactor 回退（Linux XTest 物理像素路径）
    {
        const pos2 = []
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'linux', configurable: true})
        try {
            const p2 = new InputPlayer({
                move: (x, y) => pos2.push({x, y}), button: () => {}, wheel: () => {}, key: () => true
            }, {size: {width: 1280, height: 720}, scaleFactor: 1.5})
            p2.play({t: 'move', qx: q(0.5), qy: q(0.5)})
            ok(pos2[0].x === 960 && pos2[0].y === 540,
                '无物理尺寸接口时按 scaleFactor 换算（1280*1.5 中点=960,540）',
                JSON.stringify(pos2[0]))
            p2.destroy()
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
        }
    }

    // C. 主控端黑边归一化（monitor.js 真实模块）
    console.log('\n[H] 主控端黑边归一化（monitor.js）')
    const code = fs.readFileSync(path.join(__dirname, 'monitor.js'), 'utf8')

    function makeCapture() {
        let videoHandlers = {}
        let winHandlers = {}
        const downMsgs = []
        const videoEl = {
            videoWidth: 1920, videoHeight: 1080,
            focus() {},
            getBoundingClientRect: () => videoEl._rect,
            addEventListener: (t, h) => { videoHandlers[t] = h },
            removeEventListener: (t) => { delete videoHandlers[t] },
            _rect: {left: 0, top: 0, width: 1280, height: 720}
        }
        const sandbox = {
            window: {
                addEventListener: (t, h) => { winHandlers[t] = h },
                removeEventListener: (t) => { delete winHandlers[t] }
            },
            rtcDcSendMessage: (m) => downMsgs.push(m),
            AppLog: {success() {}, error() {}, info() {}},
            setTimeout, clearTimeout, Date,
            console
        }
        vm.createContext(sandbox)
        vm.runInContext(code, sandbox)
        sandbox.monitorStart(videoEl, 1920, 1080)
        return {
            fireDown(cx, cy) {
                videoHandlers.mousedown({clientX: cx, clientY: cy, button: 0, preventDefault() {}})
                const msg = downMsgs[downMsgs.length - 1]
                return {...msg, x: msg.qx / 65535, y: msg.qy / 65535}
            },
            fire(type, extra = {}) {
                if (videoHandlers[type]) {
                    videoHandlers[type]({preventDefault() {}, clientX: 640, clientY: 360, button: 0, ...extra})
                }
            },
            setRect(w, h) {
                videoEl._rect = {left: 0, top: 0, width: w, height: h}
                winHandlers.resize() // 触发 updateViewport 重算黑边
            },
            fireWin(type, extra = {}) {
                if (winHandlers[type]) {
                    winHandlers[type]({preventDefault() {}, clientX: 640, clientY: 360, button: 0, ...extra})
                }
            },
            setMeta(w, h) { videoEl.videoWidth = w; videoEl.videoHeight = h; if (videoHandlers.loadedmetadata) videoHandlers.loadedmetadata() },
            messages: downMsgs,
            destroy() { sandbox.monitorDestroy() }
        }
    }

    const cap = makeCapture()
    cap.setRect(1280, 720)
    let m = cap.fireDown(640, 360)
    ok(near(m.x, 0.5, 0.001) && near(m.y, 0.5, 0.001), '16:9 容器中心 → (0.5,0.5)', `(${m.x.toFixed(3)},${m.y.toFixed(3)})`)
    m = cap.fireDown(0, 0)
    ok(near(m.x, 0) && near(m.y, 0), '画面左上 → (0,0)')
    m = cap.fireDown(1280, 720)
    ok(near(m.x, 1) && near(m.y, 1), '画面右下 → (1,1)')

    cap.setRect(1280, 900)
    m = cap.fireDown(640, 90)
    ok(near(m.y, 0, 0.01), '上黑边交界 y=90 → normY≈0', `normY=${m.y.toFixed(3)}`)
    m = cap.fireDown(640, 810)
    ok(near(m.y, 1, 0.01), '下黑边交界 y=810 → normY≈1', `normY=${m.y.toFixed(3)}`)
    m = cap.fireDown(640, 450)
    ok(near(m.y, 0.5, 0.01), '上下黑边容器有效区中点 → normY≈0.5', `normY=${m.y.toFixed(3)}`)
    m = cap.fireDown(640, 20)
    ok(m.y === 0, '鼠标落上黑边内 → clamp 到 0', `normY=${m.y.toFixed(3)}`)

    cap.setRect(1600, 720)
    m = cap.fireDown(160, 360)
    ok(near(m.x, 0, 0.01), '左黑边交界 x=160 → normX≈0', `normX=${m.x.toFixed(3)}`)
    m = cap.fireDown(1440, 360)
    ok(near(m.x, 1, 0.01), '右黑边交界 x=1440 → normX≈1', `normX=${m.x.toFixed(3)}`)
    m = cap.fireDown(800, 360)
    ok(near(m.x, 0.5, 0.01), '左右黑边容器有效区中点 → normX≈0.5', `normX=${m.x.toFixed(3)}`)

    // 事件绑定与元数据重算
    {
        const n0 = cap.messages.length
        cap.fire('wheel', {deltaY: 120})
        await new Promise(r => setTimeout(r, 20)) // 尾随节流窗口结束才发出
        ok(cap.messages.length === n0 + 1 && cap.messages[n0].t === 'wheel', '滚轮事件采集为 wheel')
        cap.fire('mousemove', {clientX: 700, clientY: 400})
        await new Promise(r => setTimeout(r, 20))
        ok(cap.messages.some(x => x.t === 'move'), '鼠标移动采集为 move')
        cap.fire('keydown', {code: 'KeyA', repeat: false, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false})
        const kd = cap.messages[cap.messages.length - 1]
        ok(kd.t === 'kd' && kd.c === 'KeyA' && kd.mod === 1, '键盘按下带修饰键掩码')
        const kdCount = cap.messages.length
        cap.fire('keydown', {code: 'KeyA', repeat: true})
        ok(cap.messages.length === kdCount, '重复按键被忽略')
        cap.fire('contextmenu')
        ok(true, '右键菜单被阻止不抛异常')
        cap.fireWin('blur')
        ok(cap.messages[cap.messages.length - 1].t === 'releaseAll', '窗口失焦发送 releaseAll')
        cap.setMeta(3840, 2160)
        cap.setRect(1280, 720)
        const mm = cap.fireDown(640, 360)
        ok(near(mm.x, 0.5, 0.001) && near(mm.y, 0.5, 0.001), 'loadedmetadata 后按新视频比例重算黑边仍正确')
    }
    cap.destroy()

    // 尾随节流：窗口内多次移动只发最新坐标，甩动不丢最终落点
    {
        const cap2 = makeCapture()
        const n = cap2.messages.length
        cap2.fire('mousemove', {clientX: 100, clientY: 100})
        cap2.fire('mousemove', {clientX: 200, clientY: 200})
        cap2.fire('mousemove', {clientX: 640, clientY: 360})
        await new Promise(r => setTimeout(r, 25))
        ok(cap2.messages.length === n + 1 && cap2.messages[n].t === 'move', '尾随节流窗口内只发最新一次移动')
        ok(cap2.messages[n].qx > 30000, '尾随节流发送的是末次坐标而非首次', `qx=${cap2.messages[n].qx}`)
        cap2.destroy()
    }

    // 鼠标按键卡死：mouseup 必须挂在 window，视频外释放也要抬起；
    // 上一次 up 丢失时下一次按下前先补发 up，否则被控端按钮永久按下导致后续点击全失效。
    {
        const capUp = makeCapture()
        capUp.setRect(1280, 720)
        capUp.fireDown(640, 360)
        ok(capUp.messages.length === 1 && capUp.messages[0].t === 'down', '首次按下发送 down')
        capUp.fireWin('mouseup', {button: 0, clientX: 2000, clientY: 900})
        const up = capUp.messages[capUp.messages.length - 1]
        ok(up.t === 'up' && up.b === 0, '鼠标移出视频后在 window 释放仍能抬起按钮')
        ok(up.qx === undefined && up.qy === undefined,
            'up 不带坐标，避免视频外释放被 clamp 到边缘后光标跳到角落')
        capUp.destroy()

        const capLost = makeCapture()
        capLost.setRect(1280, 720)
        capLost.fireDown(640, 360)
        capLost.fireDown(600, 300)  // 不释放，模拟 up 丢失
        const tail = capLost.messages.slice(-2)
        ok(tail[0].t === 'up' && tail[0].b === 0 && tail[1].t === 'down',
            '上一次 up 丢失时，下一次按下先补发 up 再 down（点击不再卡死）',
            tail.map(x => x.t).join('/'))
        capLost.destroy()
    }

    // D. 端到端闭环：monitor.js 真实量化输出 → input.js 真实映射
    console.log('\n[I] 端到端闭环（monitor 归一化输出 → nut 像素映射）')
    const e2e = makeCapture()
    const cases = [
        {rect: [1280, 720], client: [640, 360], expect: [960, 540], label: '中心点'},
        {rect: [1280, 720], client: [320, 180], expect: [480, 270], label: '四分之一点'},
        {rect: [1280, 900], client: [640, 450], expect: [960, 540], label: '上下黑边中点'},
        {rect: [1600, 720], client: [800, 360], expect: [960, 540], label: '左右黑边中点'},
        {rect: [1280, 720], client: [0, 0], expect: [0, 0], label: '左上角'},
        {rect: [1280, 720], client: [1280, 720], expect: [1919, 1079], label: '右下角'}
    ]
    for (const c of cases) {
        e2e.setRect(c.rect[0], c.rect[1])
        const evt = e2e.fireDown(c.client[0], c.client[1]) // 真实主控归一化消息
        runMove(evt.qx, evt.qy)                            // 真实喂给被控端
        const p = last()
        ok(p.x === c.expect[0] && p.y === c.expect[1],
            `${c.label}：${JSON.stringify(c.client)} → 量化(${evt.qx},${evt.qy}) → (${p.x},${p.y})`,
            `期望(${c.expect})`)
    }
    e2e.destroy()
    player.destroy()

    // ========== J. WebRTC 心跳与 ICE（webrtc.js） ==========
    console.log('\n[J] WebRTC 心跳与 ICE（webrtc.js）')
    {
        const rtcCode = fs.readFileSync(path.join(__dirname, 'webrtc.js'), 'utf8')
        function makeRtc() {
            const sent = []
            const logs = []
            const timers = new Map()
            let tid = 0
            const sandbox = {
                console,
                Date,
                JSON,
                Math,
                RTCPeerConnection: function () { throw new Error('不应创建连接') },
                setInterval: (fn, ms) => { const id = ++tid; timers.set(id, {fn, ms}); return id },
                clearInterval: (id) => timers.delete(id),
                setTimeout: (fn, ms) => { const id = ++tid; timers.set(id, {fn, ms}); return id },
                clearTimeout: (id) => timers.delete(id),
                AppLog: {
                    info: (s, m) => logs.push(['info', s, m]),
                    success: (s, m) => logs.push(['success', s, m]),
                    warn: (s, m) => logs.push(['warn', s, m]),
                    error: (s, m) => logs.push(['error', s, m])
                },
                window: {
                    ea: {
                        isLabPattern: () => false,
                        monitorInput: () => {},
                        maximize: () => {}, restore: () => {}, minimize: () => {}
                    }
                },
                sendMessage: (ch, data) => sent.push({ch, data})
            }
            sandbox.globalThis = sandbox
            vm.createContext(sandbox)
            vm.runInContext(rtcCode, sandbox)
            return {
                sandbox, sent, logs, timers,
                setDc: (ch) => { sandbox.__dc = ch; vm.runInContext('dc = __dc', sandbox) },
                setDc2: (ch) => { sandbox.__dc2 = ch; vm.runInContext('dc_ = __dc2', sandbox) },
                tick: (id) => { const t = timers.get(id); if (t) t.fn() },
                tickAll: () => { for (const t of [...timers.values()]) t.fn() },
                setDcMove: (ch) => { sandbox.__dcMove = ch; vm.runInContext('dcMove = __dcMove', sandbox) }
            }
        }

        // 双通道分流：点击/键盘走可靠控制通道，移动/滚轮走不可靠通道
        {
            const r = makeRtc()
            const routed = []
            const ctrl = {label: 'mwfh-ctrl', readyState: 'open', send: (v) => routed.push(['ctrl', JSON.parse(v)])}
            const move = {label: 'mwfh-move', readyState: 'open', send: (v) => routed.push(['move', JSON.parse(v)])}
            r.setDc(ctrl)
            r.setDcMove(move)
            r.sandbox.rtcDcSendMessage({t: 'down', b: 0, qx: 1, qy: 2, s: 1})
            ok(routed.length === 1 && routed[0][0] === 'ctrl' && routed[0][1].t === 'down',
                '点击事件走可靠控制通道')
            r.sandbox.rtcDcSendMessage({t: 'up', b: 0, qx: 1, qy: 2, s: 2})
            ok(routed.length === 2 && routed[1][0] === 'ctrl', '松开事件走可靠控制通道')
            r.sandbox.rtcDcSendMessage({t: 'kd', c: 'KeyA', s: 3})
            ok(routed.length === 3 && routed[2][0] === 'ctrl', '键盘事件走可靠控制通道')
            r.sandbox.rtcDcSendMessage({t: 'move', qx: 100, qy: 200, s: 4})
            ok(routed.length === 4 && routed[3][0] === 'move', '移动事件走不可靠通道')
            r.sandbox.rtcDcSendMessage({t: 'wheel', dy: 120, s: 5})
            ok(routed.length === 5 && routed[4][0] === 'move', '滚轮事件走不可靠通道')
            // 不可靠通道未 open 时退回控制通道，避免首个移动丢失
            move.readyState = 'connecting'
            r.sandbox.rtcDcSendMessage({t: 'move', qx: 1, qy: 1, s: 6})
            ok(routed.length === 6 && routed[5][0] === 'ctrl', '移动通道未就绪时退回控制通道')
            ok(/createDataChannel\(CH_CTRL, \{ordered: true\}\)/.test(rtcCode),
                '控制通道可靠有序')
            ok(/createDataChannel\(CH_MOVE, \{ordered: false, maxRetransmits: 0\}\)/.test(rtcCode),
                '移动通道无序不可靠，杜绝队头阻塞')
            ok(!/createDataChannel\([^)]*ordered: true[^)]*maxRetransmits/.test(rtcCode),
                '不再混用有序与 maxRetransmits（卡死式配置已移除）')
            ok(/frameRate: \{ideal: 30, max: 30\}/.test(rtcCode),
                '屏幕采集帧率限制为 30fps 降低编码压力')
            ok(/width: \{ideal: 3840\}[\s\S]*?height: \{ideal: 2160\}/.test(rtcCode),
                '屏幕采集请求原生 4K（3840×2160），不再把 4K/Retina 屏降采样到 2560×1440')
        }

        // 屏幕共享编码质量：applyVideoQuality 真实逻辑
        {
            const r = makeRtc()
            const track = {kind: 'video', contentHint: ''}
            const applied = []
            const sender = {
                getParameters: () => ({encodings: [{}]}),
                setParameters: (p) => { applied.push(p); return Promise.resolve() }
            }
            r.sandbox.applyVideoQuality(track, sender)
            ok(track.contentHint === 'detail', '视频轨道 contentHint=detail 优先保文字细节')
            ok(applied.length === 1 && applied[0].degradationPreference === 'balanced',
                '弱网均衡降级（同时降分辨率与帧率），避免大帧在发送队列积压')
            const enc = applied[0].encodings[0]
            ok(enc.maxBitrate === 20000000,
                '码率上限降到 20Mbps，产出速率不再远超实际带宽造成画面延迟',
                `maxBitrate=${enc.maxBitrate}`)
            ok(enc.minBitrate === 0, '取消 2Mbps 强制下限，弱网时码率能随带宽下调避免拥塞更糊')
            ok(enc.scaleResolutionDownBy === undefined && enc.maxFramerate === undefined,
                '不随 degradationPreference 下发 scaleResolutionDownBy/maxFramerate，避免 Chromium 拒绝整组参数（视频编码参数未生效根因）')
        }
        {
            const r = makeRtc()
            // getParameters 返回空 encodings 时自动补，避免 setParameters 报错
            const applied = []
            r.sandbox.applyVideoQuality({kind: 'video'}, {
                getParameters: () => ({}),
                setParameters: (p) => { applied.push(p); return Promise.resolve() }
            })
            ok(applied.length === 1 && applied[0].encodings.length === 1 &&
                applied[0].encodings[0].maxBitrate === 20000000,
                '无 encodings 时自动补齐仍正确设置 20Mbps 码率')
        }
        {
            const r = makeRtc()
            // 旧版浏览器不支持 setParameters / contentHint 时安全跳过，不影响建连
            const track = {kind: 'video'}
            let threw = false
            try {
                r.sandbox.applyVideoQuality(track, {})
                r.sandbox.applyVideoQuality(null, null)
            } catch (e) { threw = true }
            ok(!threw && r.logs.length === 0, '编码接口缺失时安全跳过，无异常无告警')
        }
        {
            const r = makeRtc()
            // setParameters 被拒绝只记日志，不抛到建连流程
            r.sandbox.applyVideoQuality({kind: 'video'}, {
                getParameters: () => ({encodings: [{}]}),
                setParameters: () => Promise.reject(new Error('参数不受支持'))
            })
            await new Promise(resolve => setImmediate(resolve))
            ok(r.logs.some(l => l[0] === 'warn' && l[2].includes('视频编码参数未生效')),
                '两次 setParameters 都失败才记告警，不影响连接')
        }
        {
            const r = makeRtc()
            // Chromium 拒绝整组参数时自动降级：只下发码率，且不报"未生效"
            const attempts = []
            r.sandbox.applyVideoQuality({kind: 'video'}, {
                getParameters: () => ({encodings: [{}]}),
                setParameters: (p) => {
                    attempts.push(JSON.parse(JSON.stringify(p)))
                    return attempts.length === 1
                        ? Promise.reject(new Error('InvalidModificationError'))
                        : Promise.resolve()
                }
            })
            await new Promise(resolve => setImmediate(resolve))
            ok(attempts.length === 2, '完整参数被拒后自动降级重试一次')
            ok(attempts[1].degradationPreference === undefined &&
                attempts[1].encodings[0].maxBitrate === 20000000,
                '降级请求只含码率参数，剔除被拒的 degradationPreference')
            ok(r.logs.some(l => l[0] === 'info' && l[2].includes('改为仅设置码率')) &&
                !r.logs.some(l => l[2].includes('视频编码参数未生效')),
                '降级成功只写信息日志，不再误报"视频编码参数未生效"')
        }
        {
            const r = makeRtc()
            // 真实调用链：采集后必须把 sender 传给 applyVideoQuality
            ok(/const sender = pc_\.addTrack\(track, localStream\)[\s\S]*?applyVideoQuality\(track, sender\)/
                .test(rtcCode), 'addTrack 返回的 sender 传入质量配置，而非丢弃')
        }

        // 完整调用链：真实跑 handleRemoteOffer，验证采集约束与编码参数确实下发
        {
            let capturedConstraints = null
            let appliedParams = null
            const videoTrack = {kind: 'video', contentHint: ''}
            const sender = {
                getParameters: () => ({encodings: [{}]}),
                setParameters: (p) => { appliedParams = p; return Promise.resolve() }
            }
            const peer = {
                onicecandidate: null,
                ondatachannel: null,
                setRemoteDescription: async () => {},
                addIceCandidate: async () => {},
                addTrack: (t) => { ok(t === videoTrack, '完整链路：采集轨道加入 PeerConnection'); return sender },
                createAnswer: async () => ({type: 'answer', sdp: 'x'}),
                setLocalDescription: async () => {
                    process.nextTick(() => { if (peer.onicecandidate) peer.onicecandidate({candidate: null}) })
                },
                localDescription: {type: 'answer', sdp: 'x'}
            }
            const sandbox = {
                console, Date, JSON, Math, Promise, Set,
                RTCPeerConnection: function () { return peer },
                RTCSessionDescription: function (s) { this.sdp = s.sdp; this.type = s.type },
                RTCIceCandidate: function (c) { Object.assign(this, c) },
                setTimeout, clearTimeout, setInterval, clearInterval,
                enterControlledMode: () => {},
                AppLog: {info(){}, success(){}, warn(){}, error(){}},
                navigator: {mediaDevices: {
                    getDisplayMedia: async (c) => {
                        capturedConstraints = c
                        return {getTracks: () => [videoTrack]}
                    }
                }},
                window: {ea: {
                    prepareInput(){}, callbackViewNode(){}, minimize(){},
                    monitorInput(){}, maximize(){}, restore(){}
                }}
            }
            vm.createContext(sandbox)
            vm.runInContext(rtcCode, sandbox)
            await sandbox.handleRemoteOffer('N', 'a:1', 's',
                {sdp: {type: 'offer', sdp: 'y'}, candidates: []})
            ok(capturedConstraints && capturedConstraints.video.width.ideal === 3840 &&
                capturedConstraints.video.height.ideal === 2160 &&
                capturedConstraints.video.frameRate.ideal === 30,
                '完整链路：采集请求原生 4K + 30fps 约束生效')
            ok(videoTrack.contentHint === 'detail', '完整链路：采集轨道设 contentHint=detail')
            ok(appliedParams && appliedParams.encodings[0].maxBitrate === 20000000 &&
                appliedParams.encodings[0].minBitrate === 0 &&
                appliedParams.degradationPreference === 'balanced',
                '完整链路：20Mbps 上限 / 0 下限 / 均衡降级参数真正下发到 sender')
        }

        // 低延迟播放与自适应码率
        {
            // 接收端：远端视频轨道 playoutDelayHint=0，避免 jitter buffer 积压
            const r = makeRtc()
            let peer = null
            r.sandbox.MediaStream = function () { this.addTrack = () => {} }
            r.sandbox.window.ea.viewOtherNode = () => {}
            r.sandbox.RTCPeerConnection = function () {
                peer = {
                    createDataChannel: () => ({readyState: 'connecting', send(){}}),
                    addTransceiver: () => {},
                    createOffer: async () => ({type: 'offer', sdp: 'x'}),
                    setLocalDescription: async () => {
                        process.nextTick(() => {
                            if (peer.onicecandidate) peer.onicecandidate({candidate: null})
                        })
                    },
                    localDescription: {type: 'offer', sdp: 'x'},
                    getSenders: () => [], getReceivers: () => [], close(){}
                }
                return peer
            }
            const videoDom = {srcObject: null, play: () => Promise.resolve()}
            const remoteTrack = {kind: 'video', playoutDelayHint: 5}
            await r.sandbox.startRtc({name: 'n', addr: 'a:1', secret: 's'}, videoDom)
            peer.ontrack({track: remoteTrack})
            peer.ontrack({track: {kind: 'audio'}})
            ok(remoteTrack.playoutDelayHint === 0,
                '远端视频轨道 playoutDelayHint=0，抖动时丢帧不积压')
            ok(videoDom.srcObject !== null, '低延迟设置后远端轨道仍正常播放')
            ok(/playoutDelayHint = 0/.test(rtcCode), '接收端低延迟播放代码就位')
        }
        {
            // 自适应码率：实测吞吐偏低时降码率；静止画面不误判；定时器可回收
            const r = makeRtc()
            const applied = []
            const sender = {
                getParameters: () => ({encodings: [{maxBitrate: 20000000}]}),
                setParameters: (p) => {
                    applied.push(p.encodings[0].maxBitrate)
                    return Promise.resolve()
                }
            }
            let nowMs = 1000
            let bytesSent = 0
            r.sandbox.Date = {now: () => nowMs}
            const peer = {
                getStats: async () => {
                    const m = new Map()
                    m.set('out', {type: 'outbound-rtp', kind: 'video', bytesSent})
                    m.set('pair', {type: 'candidate-pair', selected: true,
                        state: 'succeeded', currentRoundTripTime: 0})
                    return m
                }
            }
            r.sandbox.startBitrateAdaptation(sender, peer)
            ok(r.timers.size === 1, '自适应码率只创建一个定时器')
            const fn = r.timers.get([...r.timers.keys()][0]).fn
            const runRound = async (bytes, ms = 2000) => {
                bytesSent += bytes
                nowMs += ms
                await fn()
                await new Promise(resolve => setImmediate(resolve))
            }
            // 静止画面输出极少，不能据此误判带宽不足
            await runRound(1000)
            await runRound(1000)
            await runRound(1000)
            ok(applied.length === 0, '画面静止时码率不被误降')
            // 实测 5Mbps 远低于 20Mbps 目标：连续两轮后下调至 14Mbps
            await runRound(1250000)
            await runRound(1250000)
            await runRound(1250000)
            ok(applied.length === 1 && applied[0] === 14000000,
                '吞吐持续偏低时自动降码率，消除发送队列积压',
                `applied=${JSON.stringify(applied)}`)
            ok(r.logs.some(l => l[0] === 'warn' && l[2].includes('码率降至')),
                '降码率只写追踪日志，不打印 console')
            r.sandbox.stopBitrateAdaptation()
            ok(r.timers.size === 0, '停止自适应后定时器被回收')
            ok(/stopBitrateAdaptation\(\)/.test(rtcCode), '断开连接时停止码率自适应')
        }

        // 配置
        {
            const r = makeRtc()
            const cfg = r.sandbox.rtcConfig()
            ok(Array.isArray(cfg.iceServers) && cfg.iceServers.length === 0,
                '不配置公网 STUN，杜绝 bridge100 虚拟网卡 binding 超时刷屏')
            ok(cfg.iceCandidatePoolSize === 0,
                '候选池为 0，避免预创建时反复触发虚拟网卡 STUN 探测')
            ok(cfg.bundlePolicy === 'max-bundle', 'bundle 策略正确（单条传输通道）')
        }

        // 心跳消费
        {
            const r = makeRtc()
            ok(r.sandbox.heartbeatConsume('{"t":"hb","ts":1}') === true, 'hb 消息被消费')
            ok(r.sandbox.heartbeatConsume('{"t":"bye"}') === true, 'bye 消息被消费')
            ok(r.sandbox.heartbeatConsume('{"t":"move","x":0.5}') === false, '键鼠消息不拦截')
            ok(r.sandbox.heartbeatConsume('not-json') === false, '非法 JSON 不拦截')
            ok(r.sandbox.heartbeatConsume(null) === false, '空消息不拦截')
        }

        // 心跳启动与握手宽限：收首个心跳前 8 秒内不判超时
        {
            const r = makeRtc()
            let disconnected = 0
            r.sandbox.disconnectWatch = () => { disconnected++ }
            const ch = {readyState: 'open', send: (v) => r.sent.push(JSON.parse(v))}
            r.setDc(ch)
            r.sandbox.heartbeatStart('watch')
            ok(r.timers.size === 2, '心跳启动创建发送与检查两个定时器')
            r.tickAll() // 立即 tick：发送心跳 + 检查
            ok(r.sent.length === 1 && r.sent[0].t === 'hb', '定时器发送 hb 消息')
            ok(disconnected === 0, '未收对端心跳时先不判超时')
            r.sandbox.heartbeatStop()
            ok(r.timers.size === 0, 'heartbeatStop 清理全部定时器')
        }

        // 收 bye 立即断开
        {
            const r = makeRtc()
            let bye = 0
            r.sandbox.disconnectWatch = () => { bye++ }
            r.setDc({readyState: 'open', send: () => {}})
            r.sandbox.heartbeatStart('watch')
            r.sandbox.heartbeatConsume('{"t":"bye"}')
            ok(bye === 1, '收到 bye 立即断开一次')
            r.sandbox.heartbeatConsume('{"t":"bye"}')
            ok(bye === 1, 'hbClosing 防重复断开')
            r.sandbox.heartbeatStop()
        }

        // 主动断开通知对端
        {
            const r = makeRtc()
            r.setDc({readyState: 'open', send: (v) => r.sent.push(JSON.parse(v))})
            r.setDc2({readyState: 'open', send: (v) => r.sent.push(JSON.parse(v))})
            r.sandbox.heartbeatNotifyPeer()
            ok(r.sent.length === 2 && r.sent.every(x => x.t === 'bye'), '断开前两条通道各发一次 bye')
        }

        // ICE 收集：静默 200ms 结束、最长 1200ms 兜底
        {
            const r = makeRtc()
            const peer = {onicecandidate: null, localDescription: {sdp: 'x'}}
            const p = r.sandbox.waitAllIceComplete(peer)
            ok(typeof peer.onicecandidate === 'function', 'ICE 处理器已挂载')
            ok(rtcCode.indexOf('prepareInput()') < rtcCode.indexOf('getDisplayMedia'), '注入器预热早于系统选屏弹窗')
            ok(rtcCode.indexOf('enterControlledMode(name)') < rtcCode.indexOf('getDisplayMedia'), '被控提示早于系统选屏弹窗')
            peer.onicecandidate({candidate: {c: '1'}})
            peer.onicecandidate({candidate: {c: '2'}})
            peer.onicecandidate({candidate: null})
            const result = await p
            ok(result.candidates.length === 2 && result.sdp.sdp === 'x', '收到结束信号即返回候选与 SDP')
        }
        {
            const r = makeRtc()
            const peer = {onicecandidate: null, localDescription: {sdp: 'y'}}
            const p = r.sandbox.waitAllIceComplete(peer)
            peer.onicecandidate({candidate: {c: '1'}})
            ok([...r.timers.values()].some(t => t.ms === 1200), '最长兜底定时器为 1200ms')
            // 手动触发静默定时器
            for (const t of [...r.timers.values()]) if (t.ms === 200) t.fn()
            const result = await p
            ok(result.candidates.length === 1, '静默定时器到点即结束收集')
            ok(![...r.timers.values()].some(t => t.ms === 1200), '收集结束后兜底定时器已清理')
        }

        // ICE 候选过滤：bridge100 虚拟网卡不可达地址不得发给对端
        {
            const r = makeRtc()
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:1 1 udp 2 192.168.164.214 5000 typ host'}) === true,
                '局域网物理网卡私网候选保留')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:2 1 udp 2 240e:404:3100:fc43::1 5001 typ host'}) === true,
                '公网 IPv6 host 候选保留')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:3 1 udp 2 36.112.178.184 6000 typ srflx'}) === true,
                'srflx 公网候选保留')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:4 1 udp 2 192.168.252.7 53000 typ host'}) === true,
                '192.168.252.x 是合法私网段，不能一刀切（可能对端就在此网段）')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:5 1 udp 2 fda2:9868:dafa::1 53536 typ host'}) === false,
                'ULA IPv6（fda2: bridge100）不可公网路由，过滤')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:6 1 udp 2 fe80::1 53000 typ host'}) === false,
                'link-local IPv6 过滤')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:7 1 udp 2 169.254.3.4 53000 typ host'}) === false,
                'link-local IPv4 过滤')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:8 1 udp 2 127.0.0.1 53000 typ host'}) === false,
                'loopback IPv4 过滤')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:9 1 udp 2 ::1 53000 typ host'}) === false,
                'loopback IPv6 过滤')
            ok(r.sandbox.isUsableCandidate({candidate: 'candidate:10 1 udp 2 [fda2:9868::1] 53000 typ host'}) === false,
                '带方括号的 ULA IPv6 同样过滤')
            ok(r.sandbox.isUsableCandidate({address: 'fda2:9868:dafa::1'}) === false,
                '无 candidate 字符串但有 address 时按 address 过滤')
            ok(r.sandbox.isUsableCandidate({c: '1'}) === true,
                '无法解析地址的候选保守保留，避免误杀')
        }
        {
            const r = makeRtc()
            // 收集时实时过滤：虚拟网卡候选不进入结果，也不重置静默计时器
            const peer = {onicecandidate: null, localDescription: {sdp: 'z'}}
            const p = r.sandbox.waitAllIceComplete(peer)
            peer.onicecandidate({candidate: {candidate: 'candidate:1 1 udp 2 fda2:9868::1 1 typ host'}})
            peer.onicecandidate({candidate: {candidate: 'candidate:2 1 udp 2 192.168.164.214 5000 typ host'}})
            ok([...r.timers.values()].some(t => t.ms === 1200), '虚拟网卡候选不重置静默计时器')
            peer.onicecandidate({candidate: null})
            const result = await p
            ok(result.candidates.length === 1 && result.candidates[0].candidate.includes('192.168.164.214'),
                '只有物理网卡候选发给对端', JSON.stringify(result.candidates))
            ok(r.logs.some(l => l[2].includes('过滤虚拟网卡 1 个')),
                '过滤数量写进追踪日志便于定位', JSON.stringify(r.logs))
        }

        // 数据通道发送：仅 open 状态发送
        {
            const r = makeRtc()
            const raw = []
            r.sandbox.sendMessage({readyState: 'closed', send: (v) => raw.push(v)}, {t: 'x'})
            ok(raw.length === 0, '非 open 通道不发送')
            r.sandbox.sendMessage({readyState: 'open', send: (v) => raw.push(v)}, {t: 'x', v: 1})
            ok(raw.length === 1 && JSON.parse(raw[0]).t === 'x', 'open 通道发送对象自动序列化')
        }

        // ========== O. 完整键鼠消息流（跨模块协议一致性） ==========
        console.log('\n[O] 完整键鼠消息流（采集→序列化→过滤→解析→注入）')
        {
            const r = makeRtc()
            // 1. 主控端真实采集一条 mousedown（monitor.js）
            const flowCap = makeCapture()
            flowCap.setRect(1280, 720)
            flowCap.fireDown(320, 180)
            const down = flowCap.messages[flowCap.messages.length - 1]
            flowCap.destroy()
            ok(down.t === 'down' && down.b === 0 && typeof down.qx === 'number' && typeof down.s === 'number',
                '采集产出含类型/按键/量化坐标/序号的完整消息')

            // 2. 真实序列化：sendMessage 把对象转成 JSON 字符串上线
            const wire = []
            r.sandbox.sendMessage({readyState: 'open', send: (v) => wire.push(v)}, down)
            ok(wire.length === 1 && typeof wire[0] === 'string', '数据通道传输的是 JSON 字符串')
            const payload = wire[0]

            // 3. 被控端过滤：业务事件放行，心跳/断开被吞
            ok(r.sandbox.heartbeatConsume(payload) === false, '键鼠事件不被心跳过滤吞掉')
            ok(r.sandbox.heartbeatConsume('{"t":"hb","ts":123}') === true, '心跳消息被过滤')
            ok(r.sandbox.heartbeatConsume('{"t":"bye"}') === true, '断开通知被过滤')

            // 4. IPC 层 JSON.parse 还原（system-ipc.js monitorInput 的处理）
            const parsed = JSON.parse(payload)
            ok(parsed.qx === down.qx && parsed.qy === down.qy && parsed.s === down.s,
                'IPC 解析后字段完整一致')

            // 5. 被控端真实注入（input.js InputPlayer）
            const flowEvents = []
            const flowBackend = {
                move: (x, y) => flowEvents.push(['move', x, y]),
                button: (b, d) => flowEvents.push([d ? 'down' : 'up', b]),
                wheel: (dy) => flowEvents.push(['wheel', dy]),
                key: (c, d) => { flowEvents.push([d ? 'kd' : 'ku', c]); return true }
            }
            const flowPlayer = new InputPlayer(flowBackend)
            flowPlayer.play(parsed)
            ok(flowEvents.some(e => e[0] === 'move' && e[1] === 480 && e[2] === 270),
                '完整链路后鼠标落在 (480,270)', JSON.stringify(flowEvents))
            ok(flowEvents.some(e => e[0] === 'down' && e[1] === 0), '完整链路后左键按下')
            flowPlayer.destroy()

            // 6. 序号去重在跨序列化后仍然生效
            const dedup = []
            const dedupPlayer = new InputPlayer({...flowBackend, move: (x) => dedup.push(x)})
            dedupPlayer.play(JSON.parse(JSON.stringify({...down, t: 'move', s: 500})))
            dedupPlayer.play(JSON.parse(JSON.stringify({...down, t: 'move', qx: 60000, s: 499})))
            ok(dedup.length === 1, '跨序列化后乱序事件仍被丢弃')
            dedupPlayer.destroy()

            // 7. 断开释放：destroy 释放所有按下键，防止对端按键卡死
            const released = []
            const holdPlayer = new InputPlayer({
                move: () => {}, button: (b, d) => released.push([d ? 'down' : 'up', b]),
                wheel: () => {}, key: (c, d) => { released.push([d ? 'kd' : 'ku', c]); return true }
            })
            holdPlayer.play({t: 'down', b: 0, qx: 32768, qy: 32768, s: 800})
            holdPlayer.play({t: 'kd', c: 'KeyA', s: 801})
            holdPlayer.destroy()
            ok(released.filter(e => e[0] === 'up' && e[1] === 0).length === 1 &&
               released.filter(e => e[0] === 'ku' && e[1] === 'KeyA').length === 1,
                '断开时释放所有按住的键鼠', JSON.stringify(released))

            // 8. 页面层断开被控连接时确实调用了 stopInput
            const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
            const disc = html.slice(html.indexOf('function disconnectControlled()'), html.indexOf('function controlNode('))
            ok(disc.indexOf('stopInput()') !== -1 && disc.indexOf('rtcPc_Close()') !== -1,
                '被控断开先停注入再关连接')
            ok(html.indexOf('monitorDestroy()') < html.indexOf('rtcPcClose()'),
                '主控断开先发释放再关连接')
        }

        // 断开通道关闭：标准 RTCPeerConnection 无 dataChannels，必须关模块持有的四条通道
        {
            const r = makeRtc()
            const closed = []
            const chans = ['dc', 'dcMove', 'dc_', 'dcMove_'].map(label => ({
                label, readyState: 'open', close: () => closed.push(label), send: () => {}
            }))
            r.setDc(chans[0])
            r.setDcMove(chans[1])
            r.setDc2(chans[2])
            r.sandbox.__dcMove2 = chans[3]
            vm.runInContext('dcMove_ = __dcMove2', r.sandbox)
            await r.sandbox.peerClose({getSenders: () => [], getReceivers: () => [], close: () => {}})
            ok(closed.length === 4 && chans.every(c => closed.includes(c.label)),
                '断开时四条数据通道全部显式关闭，不再依赖不存在的 peer.dataChannels',
                JSON.stringify(closed))
            ok(!/peer\.dataChannels/.test(rtcCode),
                '断开代码不再读取标准不存在的 peer.dataChannels 属性')
        }

        // 选屏失败、建连异常都必须清理，否则控制失败后遮罩卡死且点断开无效
        ok(/屏幕采集失败：[\s\S]{0,400}disconnectControlled\(\)/.test(rtcCode),
            '屏幕采集失败时统一清理被控状态并通知对端')
        {
            const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
            const disc = html.slice(html.indexOf('function disconnectControlled()'), html.indexOf('function controlNode('))
            ok(/classList\.contains\('show'\)/.test(disc),
                '被控断开有幂等保护，避免重复 stopInput 与重复 bye')
            const view = html.slice(html.indexOf('function viewOtherNode('), html.indexOf('function disconnectWatch()'))
            ok(/startRtc\([\s\S]{0,300}?\)\.catch\(/.test(view),
                '发起连接异常被捕获并清理，不再静默失败导致无法断开')
        }

        // 第二次控制失效：旧 peer 的 closed 终态是异步投递的，若在新会话建连后才到达，
        // 旧回调会无条件调 disconnectWatch/disconnectControlled 把新会话关掉。
        {
            const r = makeRtc()
            let oldFired = 0
            let newFired = 0
            const oldPeer = {iceConnectionState: 'closed', connectionState: 'closed'}
            r.sandbox.watchPeerState(oldPeer, () => oldFired++)
            vm.runInContext('sessionSeq++', r.sandbox)
            const newPeer = {iceConnectionState: 'closed', connectionState: 'closed'}
            r.sandbox.watchPeerState(newPeer, () => newFired++)
            oldPeer.oniceconnectionstatechange()
            ok(oldFired === 0, '旧会话延迟 closed 事件不触发断开（第二次控制不被误杀）')
            newPeer.oniceconnectionstatechange()
            ok(newFired === 1, '当前会话终态事件仍能正常触发断开')
        }
        {
            const r = makeRtc()
            const closedLabels = []
            const mk = (label) => ({
                label,
                readyState: 'open',
                close() { this.readyState = 'closed'; closedLabels.push(label) },
                send: () => {}
            })
            const ctrl = mk('mwfh-ctrl')
            const move = mk('mwfh-move')
            r.setDc(ctrl)
            r.setDcMove(move)
            const peer = {
                onicecandidate: () => {}, ondatachannel: () => {}, ontrack: () => {},
                oniceconnectionstatechange: () => {}, onconnectionstatechange: () => {},
                onicegatheringstatechange: () => {}, onnegotiationneeded: () => {},
                getSenders: () => [], getReceivers: () => [], close: () => {}
            }
            r.sandbox.__oldPeer = peer
            vm.runInContext('pc = __oldPeer', r.sandbox)
            await r.sandbox.peerClose(peer, 'watch')
            ok(peer.oniceconnectionstatechange === null && peer.ondatachannel === null &&
                peer.ontrack === null && peer.onicecandidate === null,
                '关闭前解绑 peer 全部事件回调，杜绝延迟事件污染新会话')
            ok(closedLabels.length === 2, '关闭时主控两条通道被显式关闭')
            ok(vm.runInContext('pc === null && dc === null && dcMove === null', r.sandbox) === true,
                '关闭后主控引用清空，心跳与 bye 不再碰旧通道')
        }
        ok(/sessionSeq\+\+[\s\S]{0,120}?pc = new RTCPeerConnection/.test(rtcCode) &&
            /sessionSeq\+\+[\s\S]{0,120}?pc_ = new RTCPeerConnection/.test(rtcCode),
            '每次新建会话递增代次并重置防重入标志')
        {
            const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
            ok(/rtcRecv\(async[\s\S]{0,400}?try \{[\s\S]{0,400}?disconnectControlled\(\)/.test(html),
                '收到 offer 的异步回调有异常兜底并清理被控状态')
            ok(/rtcCallback\(async[\s\S]{0,400}?try \{[\s\S]{0,400}?disconnectWatch\(\)/.test(html),
                '收到 answer 的异步回调有异常兜底并清理主控状态')
            const inputCode = fs.readFileSync(path.join(__dirname, 'input.js'), 'utf8')
            ok(/function playInput[\s\S]{0,200}?if \(!player\)[\s\S]{0,200}?start\(\)/.test(inputCode),
                '注入器未就绪时自动重建，第二次控制不再静默丢弃事件')
            ok(/if \(!player\) \{[\s\S]{0,400}?logger\.warn\('INPUT', '收到键鼠事件但注入器未就绪/.test(inputCode),
                '重建失败时限流上报初始化异常，不再静默')
        }
    }

    // ========== K. 华为 IPC 装配与节点管理 ==========
    console.log('\n[K] IPC 装配与节点管理（ipc/）')
    {
        const handlers = {}
        const invokeHandlers = {}
        const clipboardWrites = []
        let clipboardFail = false
        const fakeIpc = {
            on: (name, fn) => { handlers[name] = fn },
            handle: (name, fn) => { invokeHandlers[name] = fn }
        }
        const ctx = require('./context')
        const savedDb = ctx.db
        const savedWin = ctx.win
        try {
            ctx.db = {
                data: {nodes: [], traces: [], nodeName: '测试机', secret: '', saveFolderPath: ''},
                write: async () => {}
            }
            ctx.win = {webContents: {send: () => {}}, isDestroyed: () => false}
            withMocks({
                electron: {
                    ipcMain: fakeIpc,
                    screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}})},
                    app: {getPath: () => '/tmp/downloads'},
                    dialog: {showOpenDialog: async () => ({canceled: true, filePaths: []})},
                    shell: {showItemInFolder: () => {}, openPath: () => {}},
                    clipboard: {writeText: (v) => {
                        if (clipboardFail) throw new Error('系统剪贴板被锁定')
                        clipboardWrites.push(v)
                    }},
                    nativeImage: {}, BrowserWindow: function () {}, Tray: function () {},
                    Menu: {setApplicationMenu: () => {}, buildFromTemplate: () => ({})},
                    desktopCapturer: {getSources: async () => []},
                    session: {defaultSession: {setDisplayMediaRequestHandler: () => {}}}
                },
                '../http': {start: () => {}, sendGet: async () => {}, sendPostFile: async () => {}, sendPutRtc: async () => {}},
                '../utils': require('./utils'),
                './http': {start: () => {}, sendGet: async () => {}, sendPostFile: async () => {}, sendPutRtc: async () => {}},
                './utils': require('./utils')
            }, () => {
                require('./ipc').register()
            })
            ok(['addNode', 'updateNode', 'delNode', 'sendT', 'sendF', 'minimize', 'restore', 'saveMySecret', 'prepareInput', 'stopInput', 'monitorInput'].every(k => handlers[k]), '关键单向 IPC 全部注册（含键鼠预热/停止/注入）')
            const sysCode = fs.readFileSync(path.join(__dirname, 'ipc/system-ipc.js'), 'utf8')
            ok(/ipcMain\.on\('minimize'[\s\S]*?cursor\.startAutoHide\(\)/.test(sysCode),
                '进入被控启动动态显隐（本地静止隐藏/移动显示）')
            ok(/ipcMain\.on\('restore'[\s\S]*?cursor\.stopAutoHide\(\)/.test(sysCode),
                '退出被控停止动态显隐并恢复光标')
            ok(/ipcMain\.on\('stopInput'[\s\S]*?cursor\.stopAutoHide\(\)/.test(sysCode),
                'stopInput 断开兜底停止动态显隐')
            const rtcCloseCode = fs.readFileSync(path.join(__dirname, 'webrtc.js'), 'utf8')
            ok(/peerClose\(pc_,\s*'controlled'\)\.finally\(\(\) => \{[\s\S]{0,200}?closingSession !== sessionSeq[\s\S]{0,100}?window\.ea\.restore\(\)/.test(rtcCloseCode),
                '被控关闭用 finally 恢复窗口，且会话已切换时不误清新注入器')
            ok(['get-nodes', 'get-traces', 'get-node-name', 'get-my-secret', 'get-public-ipv6', 'copy-text'].every(k => invokeHandlers[k]), '关键双向 IPC 全部注册（含系统剪贴板）')
            const psCmd = '$env:PATH -split \';\' | Select-Object -First 3\r\nGet-ChildItem "C:\\Program Files"'
            ok(await invokeHandlers['copy-text'](null, psCmd) === true, 'copy-text 写入成功')
            ok(clipboardWrites.length === 1 && clipboardWrites[0] === psCmd,
                'PowerShell 指令原样写入系统剪贴板（反斜杠/引号/分号/换行不丢失）',
                JSON.stringify(clipboardWrites[0]))
            ok(await invokeHandlers['copy-text'](null, null) === true && clipboardWrites[1] === '',
                '空值安全转为空字符串')
            clipboardFail = true
            ok(await invokeHandlers['copy-text'](null, 'x') === false,
                '系统剪贴板写入异常时 copy-text 如实返回 false')
            clipboardFail = false
            const htmlCode = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
            const copyFn = htmlCode.slice(htmlCode.indexOf('async function copyLogText'),
                htmlCode.indexOf('function openFileInExplorer'))
            ok(/window\.ea\.copyText/.test(copyFn) &&
               copyFn.indexOf('window.ea.copyText(text)') < copyFn.indexOf('await navigator.clipboard.writeText'),
                '复制优先走主进程剪贴板，navigator.clipboard 仅兜底')
            ok(/navigator\.clipboard/.test(copyFn) && /不支持剪贴板/.test(copyFn),
                '剪贴板 API 不可用时给出明确提示而非静默失败')
            ok(/const raw = document\.getElementById\('msgInput'\)\.value/.test(htmlCode) &&
               /replace\(\/\^\\s\+\|\\s\+\$\/g, ''\)/.test(htmlCode),
                '发送端只去首尾空白，PowerShell 指令内容不被 trim 破坏')
            await handlers.addNode(null, {name: 'A', addr: '192.168.1.2:5216', secret: 'x'})
            ok(ctx.db.data.nodes.length === 1, 'addNode 新增节点')
            await handlers.updateNode(null, {name: 'A', addr: '1.2.3.4:9999', secret: 'y'})
            ok(ctx.db.data.nodes[0].addr === '1.2.3.4:9999' && ctx.db.data.nodes[0].secret === 'y', 'updateNode 修改已存在节点')
            await handlers.addNode(null, {name: 'B', addr: 'b:5216'})
            await handlers.delNode(null, {name: 'A'})
            ok(ctx.db.data.nodes.length === 1 && ctx.db.data.nodes[0].name === 'B', 'delNode 按名称删除')
            const traceBefore = ctx.db.data.traces.length
            await handlers.addTrace(null, {msg: '联调-标记'})
            ok(ctx.db.data.traces.length === traceBefore + 1 && ctx.db.data.traces[0].msg === '联调-标记', 'addTrace 头部插入追踪日志')
            await handlers.clearTrace(null)
            ok(ctx.db.data.traces.length === 0, 'clearTrace 清空日志')
            const name = await invokeHandlers['get-node-name']()
            ok(name === '测试机', 'get-node-name 返回已有名称')
            await handlers.saveNodeName(null, '新名称')
            ok(await invokeHandlers['get-node-name']() === '新名称', 'saveNodeName 更新名称')
            await handlers.saveMySecret(null, 'abcd')
            ok(await invokeHandlers['get-my-secret']() === 'abcd', 'saveMySecret 更新密钥')
        } finally {
            ctx.db = savedDb
            ctx.win = savedWin
        }
    }

    // ========== L. 窗口控制（window-manager.js） ==========
    console.log('\n[L] 窗口控制（window-manager.js）')
    {
        const calls = []
        const fakeWin = {
            isDestroyed: () => false,
            isVisible: () => calls.includes('show'),
            minimize: () => calls.push('minimize'),
            restore: () => calls.push('restore'),
            show: () => calls.push('show'),
            hide: () => calls.push('hide'),
            focus: () => calls.push('focus'),
            setFullScreen: (v) => calls.push('fullscreen=' + v),
            maximize: () => calls.push('maximize'),
            unmaximize: () => calls.push('unmaximize')
        }
        const ctx = require('./context')
        const savedWin = ctx.win
        let wm
        withMocks({
            electron: {
                app: {dock: null, isPackaged: true, getPath: () => '/tmp'},
                BrowserWindow: function () { return fakeWin },
                Tray: function () { return {on: () => {}, popUpContextMenu: () => {}} },
                Menu: {setApplicationMenu: () => {}, buildFromTemplate: () => ({})},
                nativeImage: {createFromBuffer: () => ({}), createFromPath: () => ({})},
                desktopCapturer: {getSources: async () => []},
                session: {defaultSession: {setDisplayMediaRequestHandler: () => {}}}
            }
        }, () => { wm = require('./window-manager') })
        try {
            ctx.win = fakeWin
            wm.minimize()
            ok(calls.includes('minimize'), 'minimize 调用窗口 minimize')
            wm.restore()
            ok(calls.includes('restore'), 'restore 调用窗口 restore')
            wm.maximize()
            ok(calls.includes('fullscreen=true'), 'macOS maximize 走全屏语义')
            wm.unmaximize()
            ok(calls.includes('fullscreen=false'), 'macOS unmaximize 退出全屏')
            wm.showWindow()
            ok(calls.includes('show') && calls.includes('focus'), 'showWindow 显示并聚焦')
            wm.toggleWindow()
            ok(calls.includes('hide'), 'toggleWindow 在有窗口时隐藏')
            ctx.win = null
            wm.maximize()
            ok(true, '无窗口时 maximize 安全返回')
        } finally {
            ctx.win = savedWin
        }
    }

    // ========== M. HTTP 客户端请求构造（http.js） ==========
    console.log('\n[M] HTTP 客户端请求构造（http.js）')
    {
        const ctx = require('./context')
        const savedDb = ctx.db
        const savedArgs = ctx.args
        const crypto = require('node:crypto')
        const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex')
        const pad = (n) => String(n).padStart(2, '0')
        const timeKey = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`

        const requests = []
        function fakeEmitter() {
            const handlers = {}
            const emitter = {
                handlers,
                timeouts: [],
                on: (k, fn) => { handlers[k] = fn },
                emit: (k, ...args) => { if (handlers[k]) handlers[k](...args) },
                once: (k, fn) => { handlers[k] = fn },
                removeListener: (k) => { delete handlers[k] },
                setTimeout: (ms) => { emitter.timeouts.push(ms) },
                destroy: () => {},
                write: () => true,
                end: () => {},
                drain: () => {}
            }
            return emitter
        }
        function makeResponse(status, body) {
            const res = {statusCode: status, setEncoding: () => {}, handlers: {}}
            res.on = (k, fn) => { res.handlers[k] = fn }
            res.emitData = () => { if (res.handlers.data) res.handlers.data(body); if (res.handlers.end) res.handlers.end() }
            return res
        }
        let serverHandler = null
        const fakeHttp = {
            createServer: (h) => { serverHandler = h; return {on: () => {}, listen: () => {}, close: () => {}} },
            get: (opts, cb) => { const req = fakeEmitter(); requests.push({type: 'GET', opts}); const res = makeResponse(200, '{"code":200}'); cb(res); process.nextTick(() => res.emitData()); return req },
            request: (opts, cb) => { const req = fakeEmitter(); requests.push({type: 'REQUEST', opts, req}); const res = makeResponse(200, '{"code":200}'); cb(res); process.nextTick(() => res.emitData()); return req }
        }
        try {
            ctx.db = {data: {secret: 's', nodeName: 'N', traces: [], nodes: [], saveFolderPath: '/tmp'}, write: async () => {}}
            ctx.args = {port: '5200'}
            let http
            withMocks({'node:http': fakeHttp}, () => {
                delete require.cache[require.resolve('./http')]
                http = require('./http')
            })
            const url = 'http://192.168.1.2:5216/'

            // sendGet：密钥头、query 参数、地址规范化
            await http.sendGet('peer-secret', 'http://192.168.1.2:5216/', {name: 'N', data: 'hi'})
            const get = requests.find(r => r.type === 'GET')
            ok(get && get.opts.hostname === '192.168.1.2' && get.opts.port === '5216', 'sendGet 解析地址为主机与端口')
            ok(get.opts.headers['Mwfh-Secret'] === md5('Hua' + 'peer-secret' + timeKey(new Date())), 'sendGet 使用当前分钟密钥')
            ok(get.opts.path.includes('name=N') && get.opts.path.includes('data=hi'), 'sendGet 拼接 query 参数')

            // sendPutRtc：类型头、屏幕信息、端口头
            await http.sendPutRtc('peer-secret', url, 'offer', {sdp: 'x'})
            const put = requests.filter(r => r.type === 'REQUEST').slice(-1)[0]
            ok(put.opts.method === 'PUT', 'sendPutRtc 使用 PUT 方法')
            ok(put.opts.headers['Mwfh-Rtc-Type'] === 'offer' && put.opts.headers['Mwfh-My-Port'] === '5200', 'RTC 信令带类型与本机端口')
            ok(put.opts.headers['Mwfh-My-Secret'] === 's' && put.opts.headers['Mwfh-Secret'], 'RTC 信令带双方密钥')

            // IPv6 方括号清理
            await http.sendGet('peer-secret', 'http://[::1]:5216/', {})
            const v6 = requests.filter(r => r.type === 'GET').slice(-1)[0]
            ok(v6.opts.hostname === '::1', 'IPv6 地址去除方括号')

            // 非 200 响应拒绝
            const fakeHttp2 = {
                createServer: () => ({on: () => {}, listen: () => {}, close: () => {}}),
                get: (opts, cb) => { const req = fakeEmitter(); const res = makeResponse(403, '{"code":403}'); cb(res); process.nextTick(() => res.emitData()); return req },
                request: (opts, cb) => { const req = fakeEmitter(); const res = makeResponse(200, '{}'); cb(res); process.nextTick(() => res.emitData()); return req }
            }
            withMocks({'node:http': fakeHttp2}, () => {
                delete require.cache[require.resolve('./http')]
                http = require('./http')
            })
            let rejected = false
            let rejectMsg = ''
            try { await http.sendGet('s', url, {}) } catch (e) { rejected = true; rejectMsg = e.message }
            ok(rejected, '非 200 响应触发 Promise 拒绝')
            ok(rejectMsg.includes('403'), '拒绝原因带真实状态码', rejectMsg)

            // 文件上传非 200：同样必须在 end 里判定，此前先 resolve 后 reject 导致误判成功
            const tmpFile = path.join(require('node:os').tmpdir(), 'mwfh-upload-test.txt')
            fs.writeFileSync(tmpFile, 'hello')
            const fakeHttp3 = {
                ...fakeHttp2,
                request: (opts, cb) => {
                    const req = fakeEmitter()
                    requests.push({type: 'UPLOAD', opts, req})
                    const res = makeResponse(500, '{"code":500,"msg":"fail"}')
                    cb(res)
                    process.nextTick(() => res.emitData())
                    return req
                }
            }
            withMocks({'node:http': fakeHttp3}, () => {
                delete require.cache[require.resolve('./http')]
                http = require('./http')
            })
            let fileRejected = false
            try { await http.sendPostFile('s', url, tmpFile, {name: 'N'}) } catch { fileRejected = true }
            ok(fileRejected, '文件上传非 200 响应触发 Promise 拒绝')
            await new Promise(r => setTimeout(r, 20)) // 等 readStream 真正打开过再清理
            fs.unlinkSync(tmpFile)

            // 上传超时改为进度看门狗：不再对 req 设固定 socket 空闲超时，
            // 避免大文件在背压/写盘等待期被误判为"文件上传超时"。
            const reqRec = requests.filter(r => r.type === 'UPLOAD').slice(-1)[0]
            ok(reqRec && reqRec.req.timeouts.length === 0,
                '不设固定 socket 超时，杜绝慢速持续传输被误判超时',
                reqRec ? JSON.stringify(reqRec.req.timeouts) : '无')

            // 大文件（250MB 稀疏）同样路径，验证进度看门狗不按体积设死超时
            const sparseFile = path.join(require('node:os').tmpdir(), 'mwfh-sparse-250m.bin')
            const reqCountBefore = requests.length
            fs.writeFileSync(sparseFile, '')
            fs.truncateSync(sparseFile, 250 * 1024 * 1024)
            try {
                await http.sendPostFile('s', url, sparseFile, {name: 'N'})
            } catch { /* 非 200 被拒属预期 */ }
            const bigRec = requests.slice(reqCountBefore).find(r => r.type === 'UPLOAD')
            ok(bigRec && bigRec.req.timeouts.length === 0,
                '250MB 文件同样不设固定超时，靠进度续期',
                bigRec ? JSON.stringify(bigRec.req.timeouts) : '无')
            fs.unlinkSync(sparseFile)

            // 源码级：进度看门狗必须 unref、data/drain 事件续期、超时只在零进度时触发
            const httpSrc = fs.readFileSync(path.join(__dirname, 'http.js'), 'utf8')
            ok(/UPLOAD_STALL_MS\s*=\s*10\s*\*\s*60\s*\*\s*1000/.test(httpSrc),
                '连续 10 分钟零进度才判超时')
            ok(/UPLOAD_CHECK_MS\s*=\s*30\s*\*\s*1000/.test(httpSrc),
                '每 30 秒检查一次进度')
            ok(/stallTimer\.unref\(\)/.test(httpSrc), '看门狗 unref，不阻止进程退出')
            ok(/stream\.on\('data',\s*chunk\s*=>\s*noteProgress\(chunk\.length\)\)/.test(httpSrc),
                '文件数据块推进时续期')
            ok(/req\.on\('drain',\s*\(\)\s*=>\s*noteProgress\(0\)\)/.test(httpSrc),
                'socket 可写（对端在消费）时续期')
            ok(/Date\.now\(\)\s*-\s*lastProgressAt\s*>=\s*UPLOAD_STALL_MS/.test(httpSrc),
                '只有距上次进度超过阈值才判超时')

            // 服务端鉴权：直接调用捕获的 server handler
            withMocks({'node:http': fakeHttp}, () => {
                delete require.cache[require.resolve('./http')]
                http = require('./http')
            })
            const call = (headers, url = '/?name=N&data=x') => {
                const res = {code: null, body: '', headers: {}, writeHead(c) { this.code = c }, setHeader(k, v) { this.headers[k] = v }, end(b) { this.body = b || '' }}
                const req = {headers, url, method: 'GET', socket: {remoteAddress: '127.0.0.1'}, on: () => {}}
                serverHandler(req, res)
                return res
            }
            // 密钥为空：跳过鉴权，验证路由分发
            ctx.db.data.secret = ''
            ok(JSON.parse(call({}, '/?name=N&data=x').body).code === 200, '服务端密钥为空时不鉴权且正常处理 GET')
            ok(call({}, '/other').code === 404, '非根路径返回 404')
            // 密钥非空：无 header / 错误 header 被拒
            ctx.db.data.secret = 'srv-secret'
            const forbidden = call({})
            ok(forbidden.code === 403 && JSON.parse(forbidden.body).code === 403, '服务端缺密钥返回 403')
            ok(call({'Mwfh-Secret': 'bad'}).code === 403, '服务端错误密钥返回 403')
            ok(call({}, '/other').code === 403, '鉴权先于路径检查')
        } finally {
            ctx.db = savedDb
            ctx.args = savedArgs
            delete require.cache[require.resolve('./http')]
        }
    }

    // ========== M2. 文字发送真实端到端（IPC → HTTP → 服务端落库） ==========
    // M 组用 mock http，只验证请求构造；这里用真实 http 模块跑完整链路，
    // 堵住"sendT 注册了但文字到不了对方"的盲区。
    console.log('\n[M2] 文字发送真实端到端')
    {
        const ctx = require('./context')
        const logger = require('./logger')
        const ModuleSave = Module._load
        const handlers = {}
        const fakeElectron = {
            ipcMain: {on: (n, f) => { handlers[n] = f }, handle: () => {}},
            screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}})},
            app: {getPath: () => '/tmp'},
            dialog: {}, shell: {}, clipboard: {writeText: () => {}},
            nativeImage: {}, BrowserWindow: function () {}, Tray: function () {},
            Menu: {setApplicationMenu: () => {}, buildFromTemplate: () => ({})},
            desktopCapturer: {getSources: async () => []},
            session: {defaultSession: {setDisplayMediaRequestHandler: () => {}}}
        }
        const savedDb = ctx.db
        const savedArgs = ctx.args
        const savedWin = ctx.win
        let realHttp = null
        try {
            ctx.args = {port: 5291}
            ctx.db = {
                data: {
                    secret: '', nodeName: 'Sender', traces: [], saveFolderPath: '/tmp',
                    nodes: [{name: 'N', addr: '127.0.0.1:5291', secret: ''}]
                },
                write: async () => {}
            }
            ctx.win = {webContents: {send: () => {}}, isDestroyed: () => false}
            Module._load = function (r, p, i) {
                if (r === 'electron' || r === 'electron/renderer') return fakeElectron
                return ModuleSave.call(this, r, p, i)
            }
            try {
                delete require.cache[require.resolve('./ipc/transfer-ipc')]
                require('./ipc/transfer-ipc').register()
                delete require.cache[require.resolve('./http')]
                realHttp = require('./http')
                logger.bindDb()
                realHttp.start()
            } finally {
                Module._load = ModuleSave
            }

            await new Promise(r => setTimeout(r, 200))
            ok(typeof handlers.sendT === 'function', 'sendT IPC handler 真实注册成功')

            const psCmd = '$env:PATH -split \';\' | Select-Object -First 3\r\nGet-ChildItem "C:\\Program Files"'
            handlers.sendT(null, psCmd)
            await new Promise(r => setTimeout(r, 300))
            const received = ctx.db.data.traces.find(t => t.msg && t.msg.includes('$env:PATH'))
            ok(!!received, '文字经 sendT → sendGet → 真实 HTTP 服务端到达并落库')
            ok(received && received.msg === '接收到新文字信息：' + psCmd,
                'PowerShell 指令原文（反斜杠/引号/分号/换行）端到端完整无损',
                received ? JSON.stringify(received.msg) : '未收到')
            ok(received && received.type === 'log-succ', '接收日志为成功级别，追踪面板可见')

            // 无节点时给出明确提示，而不是静默什么都不做
            const before = ctx.db.data.traces.length
            const savedNodes = ctx.db.data.nodes
            ctx.db.data.nodes = []
            handlers.sendT(null, '无人可发')
            ok(ctx.db.data.traces.length > before &&
                ctx.db.data.traces[0].msg.includes('没有可发送的节点'),
                '无节点时追踪面板给出明确提示')
            ctx.db.data.nodes = savedNodes
        } finally {
            if (realHttp && realHttp.server && realHttp.server.close) {
                try { realHttp.server.close() } catch (e) { /* 已关闭 */ }
            }
            ctx.db = savedDb
            ctx.args = savedArgs
            ctx.win = savedWin
            delete require.cache[require.resolve('./http')]
        }
    }

    // ========== M3. 文件传输双方开始/完成日志（真实端到端） ==========
    console.log('\n[M3] 文件传输双方开始/完成日志')
    {
        const ctx = require('./context')
        const logger = require('./logger')
        const ModuleSave = Module._load
        const handlers = {}
        const fakeElectron = {
            ipcMain: {on: (n, f) => { handlers[n] = f }, handle: () => {}},
            screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}})},
            app: {getPath: () => '/tmp'},
            dialog: {}, shell: {}, clipboard: {writeText: () => {}},
            nativeImage: {}, BrowserWindow: function () {}, Tray: function () {},
            Menu: {setApplicationMenu: () => {}, buildFromTemplate: () => ({})},
            desktopCapturer: {getSources: async () => []},
            session: {defaultSession: {setDisplayMediaRequestHandler: () => {}}}
        }
        const savedDb = ctx.db
        const savedArgs = ctx.args
        const savedWin = ctx.win
        const tmpDir = require('node:os').tmpdir()
        const srcFile = path.join(tmpDir, 'mwfh-send-log-src.txt')
        const recvDir = path.join(tmpDir, 'mwfh-recv-' + Date.now())
        fs.writeFileSync(srcFile, 'hello file transfer log')
        let realHttp = null
        try {
            fs.mkdirSync(recvDir, {recursive: true})
            ctx.args = {port: 5292}
            ctx.db = {
                data: {
                    secret: '', nodeName: 'Sender', traces: [],
                    saveFolderPath: recvDir,
                    nodes: [{name: 'N', addr: '127.0.0.1:5292', secret: ''}]
                },
                write: async () => {}
            }
            ctx.win = {webContents: {send: () => {}}, isDestroyed: () => false}
            Module._load = function (r, p, i) {
                if (r === 'electron' || r === 'electron/renderer') return fakeElectron
                return ModuleSave.call(this, r, p, i)
            }
            try {
                delete require.cache[require.resolve('./ipc/transfer-ipc')]
                require('./ipc/transfer-ipc').register()
                delete require.cache[require.resolve('./http')]
                realHttp = require('./http')
                logger.bindDb()
                realHttp.start()
            } finally {
                Module._load = ModuleSave
            }

            await new Promise(r => setTimeout(r, 200))
            ok(typeof handlers.sendF === 'function', 'sendF IPC handler 真实注册成功')

            handlers.sendF(null, srcFile)
            await new Promise(r => setTimeout(r, 350))
            const msgs = ctx.db.data.traces.map(t => t.msg || '')

            // 发送方：开始 + 完成（含耗时）
            ok(msgs.some(m => m.includes('开始发送文件') && m.includes('mwfh-send-log-src.txt')),
                '发送方记录「开始发送文件」日志')
            ok(msgs.some(m => m.includes('文件发送完成') && m.includes('耗时') && /耗时 \d+ms/.test(m)),
                '发送方记录「文件发送完成」日志并带耗时')

            // 接收方：开始 + 完成（含大小、耗时），且保留按钮依赖的前缀
            ok(msgs.some(m => m.includes('开始接收文件') && m.includes('127.0.0.1')),
                '接收方记录「开始接收文件」日志并带来源地址')
            ok(msgs.some(m => m === '接收到新文件：mwfh-send-log-src.txt'),
                '接收成功文案前缀原样保留，不破坏「打开位置」按钮')
            ok(msgs.some(m => m.includes('文件接收完成') && m.includes('耗时') && /耗时 \d+ms/.test(m)),
                '接收方记录「文件接收完成」日志并带耗时')
            ok(fs.existsSync(path.join(recvDir, 'mwfh-send-log-src.txt')),
                '文件真实落盘，日志发生在传输完成后')

            // 无节点时给出明确提示
            const before = ctx.db.data.traces.length
            const savedNodes = ctx.db.data.nodes
            ctx.db.data.nodes = []
            handlers.sendF(null, srcFile)
            ok(ctx.db.data.traces.length > before &&
                ctx.db.data.traces[0].msg.includes('没有可发送的节点'),
                'sendF 无节点时给出明确提示，而非静默无日志')
            ctx.db.data.nodes = savedNodes
        } finally {
            if (realHttp && realHttp.server && realHttp.server.close) {
                try { realHttp.server.close() } catch (e) { /* 已关闭 */ }
            }
            ctx.db = savedDb
            ctx.args = savedArgs
            ctx.win = savedWin
            delete require.cache[require.resolve('./http')]
            try { fs.unlinkSync(srcFile) } catch (e) { /* 已清理 */ }
            try { fs.rmSync(recvDir, {recursive: true, force: true}) } catch (e) { /* 已清理 */ }
        }
    }

    // ========== M4. 大文件流式传输真实端到端 ==========
    // 12MB 数据跨多个 64KB chunk，验证流式接收（不进内存）字节完全一致、
    // 服务端 requestTimeout 已关闭（否则几百兆文件会被 408 掐断）。
    console.log('\n[M4] 大文件流式传输真实端到端')
    {
        const ctx = require('./context')
        const logger = require('./logger')
        const ModuleSave = Module._load
        const handlers = {}
        const fakeElectron = {
            ipcMain: {on: (n, f) => { handlers[n] = f }, handle: () => {}},
            screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}})},
            app: {getPath: () => '/tmp'},
            dialog: {}, shell: {}, clipboard: {writeText: () => {}},
            nativeImage: {}, BrowserWindow: function () {}, Tray: function () {},
            Menu: {setApplicationMenu: () => {}, buildFromTemplate: () => ({})},
            desktopCapturer: {getSources: async () => []},
            session: {defaultSession: {setDisplayMediaRequestHandler: () => {}}}
        }
        const savedDb = ctx.db
        const savedArgs = ctx.args
        const savedWin = ctx.win
        const tmpDir = require('node:os').tmpdir()
        const srcFile = path.join(tmpDir, 'mwfh-big-src.bin')
        const recvDir = path.join(tmpDir, 'mwfh-big-recv-' + Date.now())
        const BIG = 12 * 1024 * 1024
        let realHttp = null
        try {
            fs.mkdirSync(recvDir, {recursive: true})
            // 生成 12MB 数据：每 64KB 一块，块内字节按块序号变化，精确校验不丢不错序
            const block = Buffer.alloc(65536)
            const fd = fs.openSync(srcFile, 'w')
            const digest = require('node:crypto').createHash('sha256')
            try {
                for (let off = 0; off < BIG; off += block.length) {
                    block.fill(off % 251, 0, block.length)
                    fs.writeSync(fd, block, 0, block.length)
                    digest.update(block)
                }
            } finally { fs.closeSync(fd) }
            const expectedHash = digest.digest('hex')

            ctx.args = {port: 5293}
            ctx.db = {
                data: {
                    secret: '', nodeName: 'Sender', traces: [],
                    saveFolderPath: recvDir,
                    nodes: [{name: 'N', addr: '127.0.0.1:5293', secret: ''}]
                },
                write: async () => {}
            }
            ctx.win = {webContents: {send: () => {}}, isDestroyed: () => false}
            Module._load = function (r, p, i) {
                if (r === 'electron' || r === 'electron/renderer') return fakeElectron
                return ModuleSave.call(this, r, p, i)
            }
            try {
                delete require.cache[require.resolve('./ipc/transfer-ipc')]
                require('./ipc/transfer-ipc').register()
                delete require.cache[require.resolve('./http')]
                realHttp = require('./http')
                logger.bindDb()
                realHttp.start()
            } finally {
                Module._load = ModuleSave
            }

            ok(realHttp.server.requestTimeout === 0,
                '服务端 requestTimeout=0，大文件不会被 5 分钟默认超时回 408')

            await new Promise(r => setTimeout(r, 200))
            handlers.sendF(null, srcFile)
            // 轮询等待接收完成日志，最多 20 秒
            let done = false
            for (let i = 0; i < 100; i++) {
                await new Promise(r => setTimeout(r, 200))
                if (ctx.db.data.traces.some(t => t.msg && t.msg.includes('文件接收完成'))) {
                    done = true
                    break
                }
            }
            ok(done, '12MB 文件在流式接收下完成传输')
            const savedFile = path.join(recvDir, 'mwfh-big-src.bin')
            ok(fs.existsSync(savedFile) && fs.statSync(savedFile).size === BIG,
                '接收文件落盘且大小完整（12MB）',
                fs.existsSync(savedFile) ? String(fs.statSync(savedFile).size) : '不存在')
            if (fs.existsSync(savedFile)) {
                const got = require('node:crypto').createHash('sha256')
                    .update(fs.readFileSync(savedFile)).digest('hex')
                ok(got === expectedHash, '接收文件 SHA256 与源文件一致，跨 chunk 边界无丢失/错序')
            }
            const msgs = ctx.db.data.traces.map(t => t.msg || '')
            ok(msgs.some(m => m.includes('文件接收完成') && m.includes('12.0 MB')),
                '接收完成日志记录正确文件大小', msgs.find(m => m.includes('文件接收完成')) || '无')
            const hasFail = msgs.some(m => m.includes('文件发送失败') || m.includes('文件接收失败'))
            ok(!hasFail, '大文件传输全程无失败日志')
        } finally {
            if (realHttp && realHttp.server && realHttp.server.close) {
                try { realHttp.server.close() } catch (e) { /* 已关闭 */ }
            }
            ctx.db = savedDb
            ctx.args = savedArgs
            ctx.win = savedWin
            delete require.cache[require.resolve('./http')]
            try { fs.unlinkSync(srcFile) } catch (e) { /* 已清理 */ }
            try { fs.rmSync(recvDir, {recursive: true, force: true}) } catch (e) { /* 已清理 */ }
        }
    }

    // ========== M5. 文件传输 EPIPE 与提前失败恢复 ==========
    // 接收端落盘失败必须回传带原因的 500（而不是 RST 让对方只看到 write EPIPE），
    // 发送端收到任意响应立即停掉文件流；socket 意外断开时 EPIPE 转成可读原因。
    console.log('\n[M5] 文件传输 EPIPE 与提前失败恢复')
    {
        const ctx = require('./context')
        const logger = require('./logger')
        const ModuleSaveM5 = Module._load
        const tmpDirM5 = require('node:os').tmpdir()
        const savedDbM5 = ctx.db
        const savedArgsM5 = ctx.args
        const savedWinM5 = ctx.win
        const recvDirM5 = path.join(tmpDirM5, 'mwfh-epipe-recv-' + Date.now())
        const srcFileM5 = path.join(tmpDirM5, 'mwfh-epipe-blocked.bin')
        let realHttpM5 = null
        try {
            fs.mkdirSync(recvDirM5, {recursive: true})
            // 接收目录里预置同名目录，createWriteStream 必然失败，触发 savePostFile 的 fail()
            fs.mkdirSync(path.join(recvDirM5, 'mwfh-epipe-blocked.bin'))
            fs.writeFileSync(srcFileM5, Buffer.alloc(4 * 1024 * 1024, 7))

            ctx.args = {port: 5294}
            ctx.db = {
                data: {secret: '', nodeName: 'S', traces: [], saveFolderPath: recvDirM5, nodes: []},
                write: async () => {}
            }
            ctx.win = {webContents: {send: () => {}}, isDestroyed: () => false}
            const fakeElectronM5 = {
                ipcMain: {on: () => {}, handle: () => {}},
                screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}})},
                app: {getPath: () => '/tmp'},
                dialog: {}, shell: {}, clipboard: {writeText: () => {}},
                nativeImage: {}, BrowserWindow: function () {}, Tray: function () {},
                Menu: {setApplicationMenu: () => {}, buildFromTemplate: () => ({})},
                desktopCapturer: {getSources: async () => []},
                session: {defaultSession: {setDisplayMediaRequestHandler: () => {}}}
            }
            Module._load = function (r, p, i) {
                if (r === 'electron' || r === 'electron/renderer') return fakeElectronM5
                return ModuleSaveM5.call(this, r, p, i)
            }
            try {
                delete require.cache[require.resolve('./http')]
                realHttpM5 = require('./http')
                logger.bindDb()
                realHttpM5.start()
            } finally {
                Module._load = ModuleSaveM5
            }
            await new Promise(r => setTimeout(r, 200))

            let errMsg = ''
            try {
                await realHttpM5.sendPostFile('', 'http://127.0.0.1:5294/', srcFileM5, {name: 'N'})
            } catch (e) { errMsg = e.message }

            ok(errMsg.includes('500'), '服务端落盘失败时客户端收到 500 而非 write EPIPE', errMsg)
            ok(!/write EPIPE|ECONNRESET/i.test(errMsg), '失败原因不含裸 EPIPE', errMsg)
            ok(errMsg.includes('文件传输错误：500（'), '500 带服务端真实失败原因', errMsg)
            ok(ctx.db.data.traces.some(t => (t.msg || '').includes('文件接收失败')),
                '接收端记录文件接收失败日志')
        } finally {
            if (realHttpM5 && realHttpM5.server && realHttpM5.server.close) {
                try { realHttpM5.server.close() } catch (e) { /* 已关闭 */ }
            }
            ctx.db = savedDbM5
            ctx.args = savedArgsM5
            ctx.win = savedWinM5
            delete require.cache[require.resolve('./http')]
            try { fs.unlinkSync(srcFileM5) } catch (e) { /* 已清理 */ }
            try { fs.rmSync(recvDirM5, {recursive: true, force: true}) } catch (e) { /* 已清理 */ }
        }

        // socket 意外断开：EPIPE 必须转可读原因，并立即销毁文件流停止继续写入
        const realFsM5 = require('node:fs')
        let streamDestroyed = false
        const trackedFsM5 = {
            ...realFsM5,
            createReadStream: (p) => {
                const s = realFsM5.createReadStream(p)
                const orig = s.destroy.bind(s)
                s.destroy = (...args) => { streamDestroyed = true; return orig(...args) }
                return s
            }
        }
        const tinyEmitter = () => {
            const h = {}
            const add = (k, f) => { (h[k] || (h[k] = [])).push(f) }
            const drop = (k, f) => { if (h[k]) h[k] = h[k].filter(x => x !== f) }
            return {
                on: add,
                once: add,
                removeListener: drop,
                off: drop,
                listenerCount: (k) => h[k] ? h[k].length : 0,
                emit: (k, ...a) => { (h[k] || []).slice().forEach(f => f(...a)) },
                setTimeout: () => {},
                destroy: () => {},
                write: () => true,
                end: () => {},
                unpipe: () => {}
            }
        }
        let capturedReq = null
        const fakeHttpM5 = {
            createServer: () => ({on: () => {}, listen: () => {}, close: () => {}}),
            get: () => {},
            request: () => { capturedReq = tinyEmitter(); return capturedReq }
        }
        let mockedHttp = null
        withMocks({'node:http': fakeHttpM5, 'node:fs': trackedFsM5}, () => {
            delete require.cache[require.resolve('./http')]
            mockedHttp = require('./http')
        })
        const mockFileM5 = path.join(tmpDirM5, 'mwfh-epipe-mock.txt')
        try {
            fs.writeFileSync(mockFileM5, 'hello')
            let errMsg = ''
            const pending = mockedHttp.sendPostFile('s', 'http://127.0.0.1:5294/', mockFileM5, {name: 'N'})
                .catch(e => { errMsg = e.message })
            await new Promise(r => setImmediate(r))
            ok(capturedReq !== null, 'mock 请求已构造')
            capturedReq.emit('error', Object.assign(new Error('write EPIPE'), {code: 'EPIPE'}))
            await pending
            ok(errMsg.includes('连接被对方中断'), 'EPIPE 转为可读原因', errMsg)
            ok(!errMsg.includes('EPIPE'), '错误文案不含裸 EPIPE', errMsg)
            ok(streamDestroyed, 'socket 断开后文件流被销毁，不再继续写入')
        } finally {
            delete require.cache[require.resolve('./http')]
            try { fs.unlinkSync(mockFileM5) } catch (e) { /* 已清理 */ }
        }
    }

    // ========== M6. 上传进度看门狗不误判慢速传输 ==========
    // 大文件在背压/慢速写盘时 socket 长期无活动，旧的固定空闲超时会误判"文件上传超时"。
    // 新机制按进度续期：只要在传就永不超时；只有连续 10 分钟零进度才失败。
    console.log('\n[M6] 上传进度看门狗（慢速传输不误判）')
    {
        const ctx = require('./context')
        const ModuleSaveM6 = Module._load
        const tmpDirM6 = require('node:os').tmpdir()
        const savedDbM6 = ctx.db
        const savedArgsM6 = ctx.args
        const savedWinM6 = ctx.win
        const recvDirM6 = path.join(tmpDirM6, 'mwfh-stall-recv-' + Date.now())
        const srcFileM6 = path.join(tmpDirM6, 'mwfh-stall-src.bin')
        let realHttpM6 = null
        try {
            fs.mkdirSync(recvDirM6, {recursive: true})
            fs.writeFileSync(srcFileM6, Buffer.alloc(2 * 1024 * 1024, 11))
            ctx.db = {
                data: {secret: '', nodeName: 'S', traces: [], saveFolderPath: recvDirM6, nodes: []},
                write: async () => {}
            }
            ctx.args = {port: '5296'}
            ctx.win = null
            const fakeElectronM6 = {
                ipcMain: {on: () => {}},
                BrowserWindow: function () { return {webContents: {on: () => {}}} }
            }
            Module._load = function (r, p, i) {
                if (r === 'electron' || r === 'electron/renderer') return fakeElectronM6
                return ModuleSaveM6.call(this, r, p, i)
            }
            withMocks({}, () => {
                delete require.cache[require.resolve('./http')]
                realHttpM6 = require('./http')
                realHttpM6.start()
            })
            await new Promise(r => setTimeout(r, 150))

            let result = null
            let err = ''
            try {
                result = await realHttpM6.sendPostFile('', 'http://127.0.0.1:5296/', srcFileM6, {name: 'N'})
            } catch (e) { err = e.message }
            ok(!err && result && result.code === 200,
                '2MB 文件在进度看门狗下正常送达（无超时误判）', err || JSON.stringify(result))
            ok(!err.includes('文件上传超时'), '没有误报文件上传超时', err || '无错误')

            // 服务端落盘文件字节一致
            const saved = fs.readFileSync(path.join(recvDirM6, 'mwfh-stall-src.bin'))
            ok(saved.length === 2 * 1024 * 1024 && saved[0] === 11 && saved[saved.length - 1] === 11,
                '接收端字节完整，进度续期不丢数据')
        } finally {
            if (realHttpM6 && realHttpM6.server && realHttpM6.server.close) {
                try { realHttpM6.server.close() } catch (e) { /* 已关闭 */ }
            }
            Module._load = ModuleSaveM6
            ctx.db = savedDbM6
            ctx.args = savedArgsM6
            ctx.win = savedWinM6
            delete require.cache[require.resolve('./http')]
            try { fs.unlinkSync(srcFileM6) } catch (e) { /* 已清理 */ }
            try { fs.rmSync(recvDirM6, {recursive: true, force: true}) } catch (e) { /* 已清理 */ }
        }
    }

    // ========== N. 公网 IPv6 筛选（ip.js） ==========
    console.log('\n[N] 公网 IPv6 筛选（ip.js）')
    {
        const fakeIfaces = {
            lo: [{family: 'IPv6', address: '::1', internal: true}],
            en0: [
                {family: 'IPv6', address: 'fe80::1', internal: false},
                {family: 'IPv6', address: 'fd00::1', internal: false},
                {family: 'IPv6', address: '240e:1234::1', internal: false, flags: ['temporary']},
                {family: 'IPv6', address: '240e:abcd::2', internal: false}
            ]
        }
        const fakeOs = {networkInterfaces: () => fakeIfaces}
        const fakeHttpsFail = {
            get: () => ({
                on: (k, fn) => { if (k === 'error') process.nextTick(() => fn(new Error('offline'))) },
                setTimeout: () => {}, destroy: () => {}
            })
        }
        let ip
        withMocks({'os': fakeOs, 'node:os': fakeOs, 'https': fakeHttpsFail, 'node:https': fakeHttpsFail}, () => {
            delete require.cache[require.resolve('./ip')]
            ip = require('./ip')
        })
        const addr = await ip.getPublicIPv6()
        ok(addr === '240e:abcd::2', '过滤本地/ULA/临时地址，返回稳定公网 IPv6', String(addr))
        delete require.cache[require.resolve('./ip')]
    }

    // ========== P. 剪贴板与文字发送真实行为（vm 渲染层 + preload） ==========
    console.log('\n[P] 剪贴板与文字发送真实行为（vm 渲染层）')
    {
        const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
        const cut = (startMark, endMark) => {
            const a = html.indexOf(startMark)
            const b = html.indexOf(endMark, a)
            return html.slice(a, b)
        }
        const copyFnSrc = cut('async function copyLogText', 'function openFileInExplorer')
        const sendFnSrc = cut('function sendText', '/** 发送文件 */')
        ok(copyFnSrc.includes('async function copyLogText') && sendFnSrc.includes('function sendText'),
            '从 index.html 提取复制/发送函数源码成功')

        const psCmd = '$env:PATH -split \';\' | Select-Object -First 3\r\nGet-ChildItem "C:\\Program Files"  -Force'
        // 渲染层构造：prefix 固定 9 字符（接收到新文字信息：），日志 msg 为 prefix + 原文
        function makeEnv() {
            const state = {
                ipcResult: true,
                ipcThrow: null,
                pageThrow: null,
                ipcArg: null,
                logs: [],
                sent: [],
                pageWrites: [],
                inputValue: psCmd + '  \n'
            }
            const sandbox = {
                console,
                window: {ea: {
                    copyText: async (t) => {
                        state.ipcArg = t
                        if (state.ipcThrow) throw new Error(state.ipcThrow)
                        return state.ipcResult
                    },
                    sendT: (t) => state.sent.push(t)
                }},
                navigator: {clipboard: {
                    writeText: async (t) => {
                        if (state.pageThrow) throw new Error(state.pageThrow)
                        state.pageWrites.push(t)
                    }
                }},
                logData: [{msg: '接收到新文字信息：' + psCmd}],
                pushLog: (who, msg, level) => state.logs.push({who, msg, level}),
                document: {getElementById: (id) => {
                    if (id !== 'msgInput') return null
                    return {
                        get value() { return state.inputValue },
                        set value(v) { state.inputValue = v }
                    }
                }}
            }
            vm.createContext(sandbox)
            vm.runInContext(copyFnSrc + '\n' + sendFnSrc, sandbox)
            return {sandbox, state}
        }

        // 1. IPC 成功：走系统剪贴板，不触发页面兜底
        {
            const e = makeEnv()
            await e.sandbox.copyLogText(0)
            ok(e.state.ipcArg === psCmd, '复制去掉 9 字符前缀后原样传给主进程')
            ok(e.state.pageWrites.length === 0, 'IPC 成功时不调用 navigator.clipboard')
            ok(e.state.logs.some(l => l.level === 'log-succ' && l.msg === '已复制到剪贴板'),
                '复制成功给出明确提示')
        }
        // 2. IPC 返回 false → 页面剪贴板兜底
        {
            const e = makeEnv()
            e.state.ipcResult = false
            await e.sandbox.copyLogText(0)
            ok(e.state.pageWrites.length === 1 && e.state.pageWrites[0] === psCmd,
                'IPC 返回 false 时兜底写入页面剪贴板')
        }
        // 3. IPC 抛异常 → 兜底且告警
        {
            const e = makeEnv()
            e.state.ipcThrow = '主进程通道断开'
            await e.sandbox.copyLogText(0)
            ok(e.state.pageWrites.length === 1 && e.state.pageWrites[0] === psCmd,
                'IPC 抛异常时仍兜底写入页面剪贴板')
            ok(e.state.logs.some(l => l.level === 'log-warn' && l.msg.includes('主进程复制失败')),
                'IPC 异常有告警日志')
        }
        // 4. 两条通道都失败 → 明确错误原因
        {
            const e = makeEnv()
            e.state.ipcResult = false
            e.state.pageThrow = '拒绝访问'
            await e.sandbox.copyLogText(0)
            ok(e.state.logs.some(l => l.level === 'log-err' && l.msg.includes('拒绝访问')),
                '两种复制都失败时提示具体错误原因，不静默失败')
        }
        // 5. 页面剪贴板 API 缺失 → 明确提示
        {
            const e = makeEnv()
            e.state.ipcResult = false
            e.sandbox.navigator = {}
            await e.sandbox.copyLogText(0)
            ok(e.state.logs.some(l => l.level === 'log-err' && l.msg.includes('不支持剪贴板')),
                '页面剪贴板 API 缺失时提示不支持')
        }
        // 6. 发送端仅去首尾空白
        {
            const e = makeEnv()
            e.sandbox.sendText()
            ok(e.state.sent.length === 1 && e.state.sent[0] === psCmd,
                'PowerShell 指令内部空格/缩进/换行原样保留，仅去首尾空白')
            ok(e.state.inputValue === '', '发送后清空输入框')
        }
        // 7. 全空白内容不发送
        {
            const e = makeEnv()
            e.state.inputValue = '   \n\t  '
            e.sandbox.sendText()
            ok(e.state.sent.length === 0 && e.state.logs.some(l => l.msg === '请输入文字内容'),
                '全空白内容不发送且给出提示')
        }

        // 8. preload 真实契约：copyText 经 copy-text 通道传原文
        {
            let exposed = null
            const invoked = []
            withMocks({
                'electron/renderer': {
                    contextBridge: {exposeInMainWorld: (key, api) => { if (key === 'ea') exposed = api }},
                    ipcRenderer: {
                        on: () => {},
                        send: () => {},
                        invoke: async (ch, ...args) => { invoked.push({ch, args}); return true }
                    },
                    webUtils: {getPathForFile: () => ''}
                }
            }, () => {
                delete require.cache[require.resolve('./preload')]
                require('./preload')
            })
            ok(exposed && typeof exposed.copyText === 'function', 'preload 向渲染层暴露 copyText')
            await exposed.copyText(psCmd)
            ok(invoked.some(x => x.ch === 'copy-text' && x.args[0] === psCmd),
                'copyText 经 copy-text 通道把 PowerShell 指令原文传给主进程')
            delete require.cache[require.resolve('./preload')]
        }
    }

    console.log(`\n结果：通过 ${pass}，失败 ${fail}`)
    process.exitCode = fail === 0 ? 0 : 1
}

// ==================== 入口 ====================
const argv = process.argv.slice(2)
if (argv[0] === 'cursor') {
    cursorTool(argv[1] || 'status', argv[2])
} else if (argv.length === 0 || argv[0] === 'all') {
    runSuite().catch((e) => {
        console.error('测试异常：', e)
        process.exitCode = 1
    })
} else {
    console.log('用法：node test.js [all | cursor check | cursor watch [秒] | cursor status]')
}
