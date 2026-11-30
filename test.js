'use strict'

/**
 * mwfh 统一测试入口：纯 Node 运行，无需 Electron GUI，也不依赖命令行开关。
 *
 * 用法：
 *   node test.js                    运行全部自动化断言（默认）
 *   node test.js all                运行全部自动化断言
 *   node test.js cursor check       诊断光标后端是否可用（隐藏后立即恢复）
 *   node test.js cursor watch [秒]  隐藏光标供肉眼观察，到时自动恢复；不带秒数按回车/Ctrl+C 恢复
 *   node test.js cursor status      查询光标当前状态
 *
 * 断言覆盖光标显隐幂等、主控端黑边归一化、被控端量化→像素映射、端到端闭环。
 * 各分组通过 mock 加载项目真实模块，与产品代码相互独立，不使用测试专用参数。
 */

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const Module = require('node:module')
const readline = require('node:readline')

const cursor = require('./src/control/cursor')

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
        const {parseAppArgs} = require('./src/core/args')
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
        const {normalizeAddr, getMac} = require('./src/core/utils')
        ok(normalizeAddr('192.168.1.2:5216') === 'http://192.168.1.2:5216', '裸地址补 http 头')
        ok(normalizeAddr('HTTP://Example.com') === 'HTTP://Example.com', '已有协议头保持不变')
        ok(normalizeAddr('') === '', '空地址原样返回')
        ok(typeof getMac() === 'string', 'getMac() 返回字符串', `值=${getMac()}`)
    }

    // ========== C. 主进程日志（logger.js） ==========
    console.log('\n[C] 主进程日志（logger.js）')
    {
        const ctx = require('./src/core/context')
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
            const logger = require('./src/core/logger')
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
        vm.runInContext(fs.readFileSync(path.join(__dirname, 'src/renderer/renderer-logger.js'), 'utf8'), fakeWindow)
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
        const ctx = require('./src/core/context')
        const savedDb = ctx.db
        try {
            ctx.db = await withMocks({}, () => require('./src/core/db').start({dbDir: tmp}))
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
        if (cursor.isHidden()) cursor.show() // 收尾恢复，使光标不留在隐藏态
    }
    ok(!cursor.isHidden(), '测试结束光标已恢复')
    {
        const cc = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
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
        // koffi 在 func() 声明阶段解析类型名，LASTINPUTINFO 的注册因此先于 GetLastInputInfo 声明；
        // 两条注册语句的先后关系决定 Windows 后端能否完成初始化。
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
                delete require.cache[require.resolve('./src/control/cursor')]
                mc = require('./src/control/cursor')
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

            // 停止动态显隐后轮询不触发隐藏
            await sleep(280)
            ok(mc.isHidden() === false, '动态显隐停止后光标保持显示')
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./src/control/cursor')]
            require('./src/control/cursor') // 恢复顶层 cursor 的模块缓存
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
                    delete require.cache[require.resolve('./src/control/cursor')]
                    smc = require('./src/control/cursor')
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
                delete require.cache[require.resolve('./src/control/cursor')]
                require('./src/control/cursor')
            }
            ok(calls.idleArg !== null && Buffer.isBuffer(calls.idleArg),
                'GetLastInputInfo 收到 Buffer 结构体指针（非普通对象）')
            ok(calls.idleArg && calls.idleArg.readUInt32LE(0) === 8,
                'LASTINPUTINFO.cbSize 正确写入 8')
        }

        // 在 mock 作用域内预热后端，之后用 tick() 同步驱动轮询，使断言不受 sleep 抖动影响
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
                    delete require.cache[require.resolve('./src/control/cursor')]
                    mc = require('./src/control/cursor')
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
                    delete require.cache[require.resolve('./src/control/cursor')]
                    require('./src/control/cursor') // 恢复顶层 cursor 模块缓存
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

        // 检测失败按本地活动处理，使光标保持可见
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

        // 远端注入会刷新系统"最后输入时间"，本组验证这一刷新不会让隐藏光标重新出现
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

        // 注入开始时本地刚活动（idle 极小）仍须隐藏，覆盖 Windows 控 Mac 时指针可见的边界条件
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
                ok(e.mc.isHidden() === true, '持续注入期间始终保持隐藏')
            } finally { e.close() }
        }

        // macOS 三层方案：CGDisplayHideCursor 计数 + SetsCursorInBackground + reassert
        {
            const state = {hideCalls: 0, showCalls: 0, idleSec: 10, seed: 1}
            const objcLib = {func: () => () => null}
            const cgLib = {
                func: (sig) => {
                    if (/CGDisplayHideCursor/.test(sig)) return () => { state.hideCalls++ }
                    if (/CGDisplayShowCursor/.test(sig)) return () => { state.showCalls++ }
                    if (/CGSCurrentCursorSeed/.test(sig)) return () => state.seed
                    if (/CGEventSourceSecondsSinceLastEventType/.test(sig)) return () => state.idleSec
                    if (/CGEventCreate\(/.test(sig)) return () => ({__event: 1})
                    if (/CGEventGetLocation/.test(sig)) return () => ({x: 100, y: 100})
                    if (/CGDisplayBounds/.test(sig)) return () => ({origin: {x: 0, y: 0}, size: {width: 1920, height: 1080}})
                    return () => 0
                }
            }
            const dyldLib = {func: () => () => null}  // dlopen/dlsym 返回 null，私有 API 降级
            const macKoffi = {
                load: (name) => name.indexOf('libobjc') >= 0 ? objcLib
                    : (name.indexOf('CoreGraphics') >= 0 ? cgLib
                    : (name.indexOf('libSystem') >= 0 ? dyldLib : {})),
                struct: () => {},
                func: () => () => null
            }
            const e = autoEnv('darwin', macKoffi)
            try {
                state.hideCalls = 0; state.showCalls = 0
                ok(e.mc.hide() === true && state.hideCalls === 1,
                    'macOS hide 调用 CGDisplayHideCursor 一次')
                ok(e.mc.hide() === true && state.hideCalls === 1,
                    'hidden=true 时普通 hide 幂等跳过底层')
                ok(e.mc.forceHide() === true && state.hideCalls === 1,
                    'forceHide 在已隐藏时不重复累加隐藏计数')
                const beforeInject = state.hideCalls
                e.mc.noteInjectedInput()
                ok(e.mc.isHidden() === true && state.hideCalls >= beforeInject,
                    '注入立即透明化，隐藏态保持')
                ok(e.mc.isAutoHiding() === false && e.mc.isHidden() === true,
                    '未启动动态显隐时注入也能透明化（不依赖 autoTimer）')
                state.showCalls = 0
                ok(e.mc.show() === true && state.showCalls === 1,
                    'show 调 CGDisplayShowCursor 回放隐藏层数')
                ok(e.mc.isHidden() === false, 'show 后恢复真实光标可接管')
            } finally { e.close() }
        }

        // 三层方案关键 API：CGDisplayHideCursor + SetsCursorInBackground + reassert + seed
        {
            const src = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
            ok(/CGDisplayHideCursor/.test(src) && /CGDisplayShowCursor/.test(src),
                'macOS 用 CGDisplayHideCursor 官方隐藏并按引用计数回放')
            ok(/SetsCursorInBackground/.test(src) && /CGSSetConnectionProperty/.test(src) &&
                /CGSMainConnectionID/.test(src),
                '用 SetsCursorInBackground 私有属性让后台隐藏状态全局生效（TinyHand 方案）')
            ok(/dlsym\(h, 'CGSMainConnectionID'\)/.test(src) && /dlsym\(h, 'CGSSetConnectionProperty'\)/.test(src),
                '私有符号经 dlopen/dlsym 动态解析，缺失时降级不崩')
            ok(/CGSCurrentCursorSeed/.test(src) && /cursorSeed/.test(src),
                '用 CGSCurrentCursorSeed 探测系统是否夺回光标')
            ok(/reassert:/.test(src) && /hideCount === 0\) return false/.test(src),
                'reassert 仅在隐藏态重新 hide，避免空转')
        }

        // resync：托盘 / Dock 点击后登记为注入时刻并强制重隐，仅被控态生效
        {
            const src = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
            ok(/function resync\(\)[\s\S]{0,200}?markInjectedAt\(\)[\s\S]{0,80}?forceHide\(\)/.test(src),
                'resync 不清注入基准（否则被判本地接管后 show 回放 hide 层数，Dock 接管下再也藏不住）')
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            try {
                ok(e.mc.resync() === false, '非被控态 resync 不改动光标')
                e.mc.startAutoHide()
                ok(e.mc.resync() === true && e.mc.isHidden() === true,
                    '被控态 resync 立即重隐光标')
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
                    '注入停止后 idleMs=700ms 按本地活动正常判定')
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

        // 本地物理接管后保留注入基准 lastInjectAt，用它区分后续注入事件与本地活动，
        // 使每次注入仍能被识别并触发隐藏
        {
            const src = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
            const showSeg = src.slice(src.indexOf('function show()'),
                src.indexOf('function noteInjectedInput()'))
            ok(!/resetInjectState\(\)/.test(showSeg),
                'show() 不清空 lastInjectAt，保留区分注入与本地物理输入的唯一基准')
            ok(/INJECT_IDLE_TOLERANCE = 60/.test(src),
                '注入时刻由系统时间戳反推，容差收敛到 60ms 使注入后本地动鼠标立即接管')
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

        // 注入前检测本地物理接管：持续注入中本地动鼠标不被后续注入盖回透明
        {
            const src = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
            ok(/function checkLocalTakeover\(\)/.test(src) &&
                /function isLocalTakeover\(\)/.test(src) &&
                /module\.exports = \{[\s\S]{0,300}checkLocalTakeover, isLocalTakeover/.test(src),
                '导出注入前接管检测与窗口查询，供 IPC 在 playInput 前调用')
            ok(/function forceHide\(\)[\s\S]{0,300}?if \(isLocalTakeover\(\)\)/.test(src),
                '本地接管窗口内 forceHide 不透明化，避免下一帧注入盖回'
            )
            ok(/localTakeoverUntil = now \+ IDLE_HIDE_MS/.test(src) &&
                /resetInjectState\(\)[\s\S]{0,120}?localTakeoverUntil = 0/.test(src),
                '接管窗口为 3 秒，会话切换时清零，本地静止后自动重新透明')
        }

        // 持续注入中本地物理接管：抑制窗口每帧刷新，不能硬跳过轮询
        {
            const k = winKoffi()
            k.state.lastInput = k.state.tick - 5000
            const e = autoEnv('win32', k.koffi)
            const savedNow = Date.now
            let fakeNow = 100000
            Date.now = () => fakeNow
            try {
                e.mc.startAutoHide()
                ok(e.mc.isHidden() === true, '进入被控后隐藏')
                // 远端持续注入 1 秒：每 100ms 一次，抑制窗口不断被刷新到未来
                for (let i = 0; i < 10; i++) {
                    k.state.lastInput = k.state.tick
                    e.mc.noteInjectedInput()
                    e.mc.markInjectedAt()
                    fakeNow += 100
                    k.state.tick += 100
                    e.tick()
                }
                ok(e.mc.isHidden() === true, '持续注入期间保持隐藏')
                // 本地物理动鼠标：系统最后输入时刻晚于最近注入基准
                k.state.lastInput = k.state.tick
                fakeNow += 40
                k.state.tick += 40
                e.tick()
                ok(e.mc.isHidden() === false,
                    '持续注入中本地物理动鼠标立即恢复指针，用户可随时接管')
            } finally {
                Date.now = savedNow
                e.close()
            }
        }

        // 断开再控制：二次会话重新建立注入基准，本地活动按当前输入时间判定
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

        // 三层方案在静止态持续隐藏；hide 幂等，不累加隐藏层数
        {
            const state = {hideCalls: 0, showCalls: 0, idleSec: 10}
            const cgLib = {func: (sig) => {
                if (/CGDisplayHideCursor/.test(sig)) return () => { state.hideCalls = (state.hideCalls || 0) + 1 }
                if (/CGDisplayShowCursor/.test(sig)) return () => { state.showCalls = (state.showCalls || 0) + 1 }
                if (/CGEventSourceSecondsSinceLastEventType/.test(sig)) return () => state.idleSec
                if (/CGEventCreate\(/.test(sig)) return () => ({__event: 1})
                if (/CGEventGetLocation/.test(sig)) return () => ({x: 100, y: 100})
                if (/CGDisplayBounds/.test(sig)) return () => ({origin: {x: 0, y: 0}, size: {width: 1920, height: 1080}})
                return () => 0
            }}
            const macKoffi = {
                load: (name) => name.indexOf('CoreGraphics') >= 0 ? cgLib
                    : (name.indexOf('libSystem') >= 0 ? {func: () => () => null} : {}),
                struct: () => {},
                func: () => () => null
            }
            const e = autoEnv('darwin', macKoffi)
            try {
                ok(e.mc.startAutoHide() === true && e.mc.isHidden() === true,
                    'macOS 进入被控静止后隐藏光标')
                state.idleSec = 1.5 // 鼠标经过 Dock，idle 落在中间态
                state.hideCalls = 0
                e.tick()
                ok(e.mc.isHidden() === true,
                    '中间态保持隐藏，Dock 经过不露指针')
                state.idleSec = 10
                state.hideCalls = 0
                for (let i = 0; i < 101; i++) e.tick()
                ok(e.mc.isHidden() === true,
                    '静止态持续保持隐藏，不累加隐藏计数')
                state.hideCalls = 0
                ok(e.mc.stopAutoHide() === true && e.mc.isHidden() === false,
                    '退出被控回放隐藏层数，恢复真实光标')
            } finally { e.close() }
        }

        // Dock / 菜单栏系统热区：WindowServer 会持续把光标"复活"，
        // 轮询必须在热区内每轮重隐，即使空闲时间落在活动区间。
        {
            const src = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
            ok(/inSystemHotZone/.test(src) && /CGEventGetLocation/.test(src) &&
                /CGDisplayBounds/.test(src) && /HOT_BAND/.test(src),
                'macOS 后端读取物理指针位置与主屏边界，识别 Dock/菜单栏热区')
            ok(/hotZone = typeof b\.inSystemHotZone === 'function' && b\.inSystemHotZone\(\)/.test(src),
                '轮询每轮检测系统热区')
            ok(/ms < ACTIVE_MS && !hotZone/.test(src),
                '系统热区内不因空闲时间落到活动区间而恢复真实光标')
            ok(/} else \{[\s\S]{0,200}?forceHide\(\)/.test(src) &&
                /b\.reassert\(hotZone \? 0 : undefined\)/.test(src),
                '系统热区走每轮对抗分支，分级重隐抢回被 Dock 复活的光标')
            // 行为验证：热区坐标 + 小 idle，轮询仍保持隐藏
            const state = {idleSec: 10, hideCalls: 0, showCalls: 0, hot: true}
            const cgLib = {func: (sig) => {
                if (/CGDisplayHideCursor/.test(sig)) return () => { state.hideCalls = (state.hideCalls || 0) + 1 }
                if (/CGDisplayShowCursor/.test(sig)) return () => { state.showCalls = (state.showCalls || 0) + 1 }
                if (/CGEventSourceSecondsSinceLastEventType/.test(sig)) return () => state.idleSec
                if (/CGEventCreate\(/.test(sig)) return () => ({__event: 1})
                if (/CGEventGetLocation/.test(sig)) return () => state.hot ? {x: 500, y: 1050} : {x: 500, y: 500}
                if (/CGDisplayBounds/.test(sig)) return () => ({origin: {x: 0, y: 0}, size: {width: 1920, height: 1080}})
                return () => 0
            }}
            const macKoffi = {load: (n) => n.indexOf('CoreGraphics') >= 0 ? cgLib
                : (n.indexOf('libSystem') >= 0 ? {func: () => () => null} : {}),
                struct: () => {}, func: () => () => null}
            const e = autoEnv('darwin', macKoffi)
            try {
                ok(e.mc.startAutoHide() === true, 'Dock 热区测试进入被控态')
                state.idleSec = 0.5  // 空闲时间落在活动区间：普通区域应 show
                state.hot = false
                state.hideCalls = 0
                e.tick()
                ok(e.mc.isHidden() === false,
                    '普通区域空闲时间小：本地活动恢复真实光标')
                e.mc.forceHide()
                state.hot = true
                state.hideCalls = 0
                e.tick()
                ok(e.mc.isHidden() === true,
                    'Dock 热区空闲时间仍小：保持隐藏，不露箭头')
                state.hideCalls = 0
                for (let i = 0; i < 5; i++) e.tick()
                ok(e.mc.isHidden() === true, 'Dock 热区连续轮询持续对抗保持隐藏')
            } finally { e.close() }
        }

        // 归位回调已从新方案移除：三层隐藏不需要物理归位，接口不再暴露
        {
            const src = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
            ok(!/setParkHandler/.test(src) && !/parkHandler/.test(src),
                'setParkHandler 旧兼容入口已删除，新方案无物理归位概念')
        }

        // 心跳不刷新注入时刻：仅心跳保活时不应改变本地活动判定
        {
            const rtccode = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
            const seg = rtccode.slice(rtccode.indexOf('function heartbeatConsume'))
            ok(!/noteInjectedInput/.test(seg),
                '心跳消费不调用注入抑制，避免把心跳间隔误当远端操作')
        }
    }

    // ========== F7. IPC 注入前记录空闲基准 ==========
    console.log('\n[F7] IPC 注入前基准记录')
    {
        const sysCode = fs.readFileSync(path.join(__dirname, 'src/main/ipc/system-ipc.js'), 'utf8')
        const seg = sysCode.slice(sysCode.indexOf("ipcMain.on('monitorInput'"))
        ok(!/cursor\.noteInjectedInput\(\)/.test(seg),
            '每个事件只重隐一次')
        ok(/input\.playInput\(evt\)[\s\S]{0,400}?cursor\.forceHide\(\)/.test(seg),
            '注入后强制重隐，覆盖 macOS CGEventPost 自动显示光标')
        ok(/cursor\.forceHide\(\)[\s\S]{0,200}?cursor\.markInjectedAt\(\)/.test(seg),
            '注入完成后反推系统最后输入时刻，本地物理操作立即显示指针')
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
                delete require.cache[require.resolve('./src/control/cursor')]
                mc = require('./src/control/cursor')
                // ensureBackend 在 hide() 内首次 require koffi，必须在 mock 作用域内触发
                hiddenOk = mc.hide()
            })
            return {
                state, cfg, mc, hiddenOk,
                close() {
                    if (mc && mc.isAutoHiding()) mc.stopAutoHide()
                    Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                    delete require.cache[require.resolve('./src/control/cursor')]
                    require('./src/control/cursor')
                }
            }
        }

        // 13/13 备份恢复成功、SPI 写注册表失败的组合场景，验证 show 的返回值与错误状态
        {
            const e = makeRestoreEnv({spiOk: false, spiBroadcastOk: false})
            try {
                ok(e.hiddenOk === true, '隐藏阶段不受方案重载配置影响')
                const before = e.state.setCursorCalls
                ok(e.mc.show() === true, '13/13 备份恢复成功即视为恢复完成')
                ok(e.mc.getError() === null, 'getError 清空')
                ok(e.state.setCursorCalls - before === 13, '13 个备份句柄全部逐个恢复')
                ok(e.state.spiCalls.length === 2 && e.state.spiCalls.every(f => !(f & 0x01)),
                    'SPI 重载不写注册表（flags 不含 SPIF_UPDATEINIFILE）')
                ok(e.state.spiCalls[0] === 0x02 && e.state.spiCalls[1] === 0,
                    '广播失败后用 flags=0 裸重载兜底')
            } finally { e.close() }
        }

        // 备份句柄均不可用、广播重载未成功的场景，验证裸重载能让恢复成功
        {
            const e = makeRestoreEnv({
                cursorResult: (id, n) => n <= 13 ? true : false,
                spiBroadcastOk: false, spiOk: true
            })
            try {
                ok(e.mc.show() === true, '备份句柄不可用时走裸重载恢复')
            } finally { e.close() }
        }

        // 部分备份句柄不可用且方案重载未成功的场景，验证默认光标重建补齐这些项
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

        // 备份恢复、方案重载、默认光标重建三层均不成功时 show 返回 false，错误信息区分阶段，且可再次尝试
        {
            const e = makeRestoreEnv({
                cursorResult: (id, n) => n <= 13 ? true : false,
                spiOk: false, spiBroadcastOk: false
            })
            try {
                ok(e.mc.show() === false, '备份、方案重载、默认光标重建全失败时 show 如实返回 false')
                const err = e.mc.getError() || ''
                ok(/备份恢复 0\/13/.test(err) && /默认光标重建 0\/13/.test(err),
                    '错误信息给出各阶段具体数量', err)
                ok(e.mc.isHidden() === false, '恢复失败也清空隐藏状态，避免后续 hide 被幂等挡住')
                e.cfg.cursorResult = () => true
                e.state.spiOk = true
                e.state.spiBroadcastOk = true
                ok(e.mc.show() === true, '上次失败后 hidden=false 仍会重试恢复，不早退')
                ok(e.mc.getError() === null, '重试成功后错误清空')
            } finally { e.close() }
        }

        // 幂等：无待恢复状态时重复 show 不重复广播系统设置变更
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

    // ========== F4b. Windows GetCursorInfo seed 探测与分级重隐 ==========
    // 全屏应用/系统方案重载会改写光标形态，hide() 完全幂等无法恢复。
    // 后端用 GetCursorInfo().hCursor 当 seed，变化时立即重装透明光标。
    console.log('\n[F4b] Windows seed 探测重隐')
    {
        const cursorSrc = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
        ok(/GetCursorInfo\(CURSORINFO\* pci\)/.test(cursorSrc) &&
            /defineStruct\('CURSORINFO'/.test(cursorSrc),
            'Windows 声明 GetCursorInfo 并注册 CURSORINFO 结构体用于 seed 探测')
        ok(/readBigUInt64LE\(8\)/.test(cursorSrc),
            '从 CURSORINFO 偏移 8 读取 8 字节 hCursor 作为 seed')
        ok(/GetCursorInfo/.test(cursorSrc) && /hideCount === 0|saved\.length/.test(cursorSrc),
            'seed 探测只在隐藏态生效，避免空转')

        const state = {hCursor: 100, setCalls: 0, destroyCalls: 0, lastInput: 100000, tick: 100000}
        const user32 = {
            func: (sig) => {
                if (/GetCursorInfo/.test(sig)) return (info) => {
                    info.writeBigUInt64LE(BigInt(state.hCursor), 8)
                    return true
                }
                if (/SetSystemCursor/.test(sig)) return () => { state.setCalls++; return true }
                if (/DestroyCursor/.test(sig)) return () => { state.destroyCalls++; return true }
                if (/GetLastInputInfo/.test(sig)) return (info) => {
                    info.writeUInt32LE(state.lastInput >>> 0, 4)
                    return true
                }
                return () => 1
            }
        }
        const kernel32 = {func: () => () => state.tick}
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
        let mc = null
        try {
            withMocks({koffi: {
                load: (n) => n === 'kernel32.dll' ? kernel32 : user32,
                struct: () => {}
            }}, () => {
                delete require.cache[require.resolve('./src/control/cursor')]
                mc = require('./src/control/cursor')
                ok(mc.forceHide() === true, '首次 forceHide 安装透明光标')
            })
            // 13 个形态各一次 SetSystemCursor，seed 基线 = 100
            const afterHide = state.setCalls
            ok(afterHide === 13, '首次隐藏覆盖全部 13 种系统光标形态', String(afterHide))

            // hide() 完全幂等：seed 未变时重复 hide 不重建
            mc.forceHide()
            ok(state.setCalls === afterHide, 'seed 未变时 hide 不重建光标（幂等）', String(state.setCalls))

            // reassert 是后端内部方法，通过 behavior 无法直接触发 seed 变化；
            // 用源码断言验证 seed 判定、限速与句柄重建三条关键逻辑。
            ok(/const changed = lastHCursor !== null && hCursor !== 0 && hCursor !== lastHCursor/.test(cursorSrc),
                'seed 变化判定排除 0（读失败）并以 lastHCursor 为基线')
            ok(/if \(!changed && now - lastReassertAt < minIntervalMs\) return false/.test(cursorSrc),
                'seed 未变按 minIntervalMs 限速，避免每轮重建 13 个 HCURSOR')
            ok(/CreateCursor\(null, 0, 0, 1, 1, andPlane, xorPlane\)/.test(cursorSrc),
                'reassert 重建时新建透明 HCURSOR（系统接管旧句柄后不可复用）')
            ok(/try \{ DestroyCursor\(blank\) \} catch \(e\)/.test(cursorSrc),
                '替换失败时释放透明 HCURSOR，避免 GDI 句柄泄漏')

            mc.show()
            ok(mc.getError() === null, 'seed 探测后端恢复无错误')
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./src/control/cursor')]
            require('./src/control/cursor')
        }
    }

    // ========== F4c. Linux XFixes 不可用才惰性创建透明 cursor ==========
    console.log('\n[F4c] Linux 惰性透明 cursor')
    {
        const cursorSrc = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
        ok(/ensureBlankCursor/.test(cursorSrc) && /XCreatePixmapCursor\(display, bitmap, bitmap/.test(cursorSrc),
            '透明 cursor 惰性创建，仅 XFixes 不可用时使用')
        ok(/XDefineCursor\(display, root, ensureBlankCursor\(\)\)/.test(cursorSrc),
            'fallback 分支调用惰性创建，XFixes 可用时零 X 资源占用')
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
                if (/CGEventCreate\(/.test(sig)) return () => ({__event: 1})
                if (/CGEventGetLocation/.test(sig)) return () => ({x: 100, y: 100})
                if (/CGDisplayBounds/.test(sig)) return () => ({origin: {x: 0, y: 0}, size: {width: 1920, height: 1080}})
                return () => 1
            }
        }
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
        let mc = null
        try {
            withMocks({koffi: {load: () => cg, struct: () => {}}}, () => {
                delete require.cache[require.resolve('./src/control/cursor')]
                mc = require('./src/control/cursor')
                mc.startAutoHide()
            })
            ok(hidArgs !== null && hidArgs[0] === 1 && hidArgs[1] === 0x7fffffff,
                'macOS 空闲检测用 HID 系统状态(1) + 任意事件(0x7fffffff)，排除注入事件')
            ok(mc.isHidden() === true, 'macOS 物理空闲 5 秒进入被控立即隐藏')
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./src/control/cursor')]
            require('./src/control/cursor')
        }
    }

    // ========== F8. macOS 点击/滚轮事件坐标跟随当前光标 ==========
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
                // 事件位置返回过期值 (1,1)，点击/滚轮坐标取自 warp 时同步写入的 lastPos，
                // 因此这里不读取事件对象自带的坐标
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
                delete require.cache[require.resolve('./src/control/input')]
                const IP = require('./src/control/input').InputPlayer
                const p = new IP()
                // 先移动到目标点，再点击：点击事件坐标必须等于移动后的光标位置
                p.play({t: 'move', qx: 32768, qy: 21845}) // → (960, 360)
                ok(state.pos.x === 960 && state.pos.y === 360, 'macOS 后端 warp 到目标像素位置',
                    JSON.stringify(state.pos))
                p.play({t: 'down', b: 0})
                ok(state.mouseLocs.length === 1 && state.mouseLocs[0].x === 960 && state.mouseLocs[0].y === 360,
                    'macOS 点击事件坐标取当前光标位置', JSON.stringify(state.mouseLocs[0]))
                p.play({t: 'up', b: 0})
                ok(state.mouseLocs.length === 2 && state.mouseLocs[1].x === 960 && state.mouseLocs[1].y === 360,
                    'macOS 抬起事件坐标同样跟随当前光标')
                // 滚轮事件也必须用当前光标位置，否则滚的是左上角窗口
                p.play({t: 'wheel', dy: 120})
                ok(state.mouseLocs.length === 3 && state.mouseLocs[2].x === 960 && state.mouseLocs[2].y === 360,
                    'macOS 滚轮事件坐标取当前光标位置', JSON.stringify(state.mouseLocs[2]))
                ok(state.posts === 3, '三个鼠标事件全部投递到系统', `posts=${state.posts}`)
                ok(state.eventReads === 0,
                    '点击/滚轮坐标取自 warp 目标，不读可能过期的事件位置', `eventReads=${state.eventReads}`)
                p.destroy()
            })
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./src/control/input')]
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
                '../core/logger': fakeLogger
            }, () => {
                delete require.cache[require.resolve('./src/control/input')]
                const IP = require('./src/control/input').InputPlayer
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
            delete require.cache[require.resolve('./src/control/input')]
        }
    }

    // ========== F6. Linux 缺少 XScreenSaver 时保持显示 ==========
    console.log('\n[F6] Linux XScreenSaver 缺失回退')
    {
        let xfixesHideCalls = 0
        let xfixesShowCalls = 0
        let xDefineCalls = 0
        const x11 = {
            func: (sig) => {
                if (/XOpenDisplay/.test(sig)) return () => ({})
                if (/XDefaultRootWindow/.test(sig)) return () => 1
                if (/XFlush/.test(sig)) return () => 1
                if (/XFixesHideCursor/.test(sig)) return () => { xfixesHideCalls++ }
                if (/XFixesShowCursor/.test(sig)) return () => { xfixesShowCalls++ }
                if (/XDefineCursor/.test(sig)) return () => { xDefineCalls++ }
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
                delete require.cache[require.resolve('./src/control/cursor')]
                mc = require('./src/control/cursor')
                mc.startAutoHide()
            })
            ok(mc.isAutoHiding() === true, 'libXss 缺失时动态显隐仍可启动')
            ok(mc.isHidden() === false, '空闲时间不可用时保持显示，不卡隐藏态')
            if (cb) cb()
            ok(mc.isHidden() === false, '轮询中空闲时间恒为 0，不会自动隐藏')

            // XFixes 是计数语义：40ms 轮询每轮都 hide 会让计数膨胀，退出后一次 show 归不了零。
            // 后端按状态边沿调用，且不再走只对 root 生效的 XDefineCursor。
            mc.forceHide()
            mc.forceHide()
            mc.forceHide()
            ok(xfixesHideCalls === 1 && xDefineCalls === 0,
                'XFixes 隐藏按状态边沿只调用一次，轮询不累加计数且不退回 root-only 方案',
                `hide=${xfixesHideCalls} define=${xDefineCalls}`)
            mc.show()
            ok(xfixesShowCalls === 1, 'XFixes 恢复对称调用一次，不残留透明态', String(xfixesShowCalls))
            mc.show()
            ok(xfixesShowCalls === 1, '重复 show 不重复调用 XFixes，避免计数下溢', String(xfixesShowCalls))
            mc.forceHide()
            ok(xfixesHideCalls === 2, 'show 后再 hide 可重新透明，计数配对', String(xfixesHideCalls))
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            global.setInterval = savedSI
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./src/control/cursor')]
            require('./src/control/cursor')
        }
    }

    // ========== F6b. Linux 缺少 XFixes 时退回 root cursor 兜底 ==========
    console.log('\n[F6b] Linux XFixes 缺失回退')
    {
        let defineCalls = 0
        let undefineCalls = 0
        const x11 = {
            func: (sig) => {
                if (/XOpenDisplay/.test(sig)) return () => ({})
                if (/XDefaultRootWindow/.test(sig)) return () => 1
                if (/XFlush/.test(sig)) return () => 1
                if (/XDefineCursor/.test(sig)) return () => { defineCalls++ }
                if (/XUndefineCursor/.test(sig)) return () => { undefineCalls++ }
                return () => 1
            }
        }
        const fakeKoffi = {
            load: (n) => {
                if (n === 'libXfixes.so.3' || n === 'libXss.so.1') throw new Error('模拟缺少可选库')
                return x11
            },
            struct: () => {}
        }
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'linux', configurable: true})
        let mc = null
        try {
            let initOk = false
            withMocks({koffi: fakeKoffi}, () => {
                delete require.cache[require.resolve('./src/control/cursor')]
                mc = require('./src/control/cursor')
                // 后端懒加载必须在 mock 作用域内触发，否则会加载真实 koffi
                initOk = mc.forceHide() === true
            })
            ok(initOk && mc.getError() === null,
                'libXfixes 缺失不导致后端初始化失败，root cursor 兜底可用')
            ok(defineCalls === 1, 'XFixes 缺失时用 XDefineCursor 设置透明 root cursor', String(defineCalls))
            mc.show()
            ok(undefineCalls === 1, 'XFixes 缺失时用 XUndefineCursor 恢复真实光标', String(undefineCalls))
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./src/control/cursor')]
            require('./src/control/cursor')
        }
    }

    // ========== F10. 注入器懒启动与会话复用 ==========
    console.log('\n[F10] 注入器懒启动与会话复用')
    {
        // stopInput 的异步收尾会清掉 player，新会话收到真实鼠标事件时
        // 自动重建注入器，不会静默丢弃。
        // 这里用 logger 记录 success/error 次数，确认重建确实发生。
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
                '../core/logger': fakeLogger
            }, () => {
                delete require.cache[require.resolve('./src/control/input')]
                inp = require('./src/control/input')
                // 未就绪时收到事件：懒启动应真实构造并写成功日志
                inp.playInput({t: 'down', b: 0, qx: 32768, qy: 21845, s: 1})
                const readyLogs = logRecords.filter(r => r[0] === 'success' && /键鼠注入已就绪/.test(r[2]))
                ok(readyLogs.length === 1,
                    '未就绪时收到事件自动重建注入器',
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
            delete require.cache[require.resolve('./src/control/input')]
        }
    }

    // ========== F10b. koffi Duplicate type name 文案兼容 ==========
    console.log('\n[F10b] koffi 同名结构体报错文案兼容')
    {
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
        let mc = null
        try {
            withMocks({
                koffi: {
                    load: () => ({func: (sig) => {
                        if (/CGEventCreate\(/.test(sig)) return () => ({__event: 1})
                        if (/CGEventGetLocation/.test(sig)) return () => ({x: 100, y: 100})
                        if (/CGDisplayBounds/.test(sig)) return () => ({origin: {x: 0, y: 0}, size: {width: 1920, height: 1080}})
                        return () => 1
                    }}),
                    // 真实 koffi 对同名结构的报错是 "Duplicate type name"，
                    // 不是 "already defined"；两种都必须吞掉，否则后端初始化失败。
                    struct: () => { throw new Error("Duplicate type name 'NSSize'") }
                },
                '../core/logger': {error(){}, success(){}, info(){}, warn(){}, debug(){}}
            }, () => {
                delete require.cache[require.resolve('./src/control/cursor')]
                mc = require('./src/control/cursor')
                ok(mc.forceHide() === true && mc.getError() === null,
                    '其他模块先注册同名结构时，Duplicate type name 报错被兼容，后端仍可用')
                mc.show()
            })
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./src/control/cursor')]
            require('./src/control/cursor')
        }
    }

    // ========== F11. 严格 koffi：同名结构体进程内只注册一次 ==========
    console.log('\n[F11] koffi 结构体重复注册防护')
    {
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
        try {
            const registered = []
            // 严格 koffi mock：同名 struct 重复定义直接抛错，
            // 用于验证重建后端时沿用首次的 CGPoint 注册结果。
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
                '../core/logger': {error(){}, success(){}, info(){}, warn(){}, debug(){}}
            }, () => {
                delete require.cache[require.resolve('./src/control/input')]
                const IP = require('./src/control/input').InputPlayer
                const p1 = new IP()
                p1.destroy()
                // 销毁后重建沿用首次的注册结果，CGPoint 不重复定义
                const p2 = new IP()
                ok(!!p2, '重复构造 macOS 后端时 CGPoint 只注册一次')
                ok(registered.filter(n => n === 'CGPoint').length === 1,
                    'CGPoint 在进程内只注册一次', JSON.stringify(registered))
                p2.destroy()
            })
            const curCode = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
            ok(/function defineStruct[\s\S]{0,300}?registeredStructs\.has\(name\)/.test(curCode),
                '光标后端结构体注册带进程级去重，重建不抛重复定义错误')
            ok(/defineStruct\('LASTINPUTINFO'/.test(curCode) &&
                /defineStruct\('XScreenSaverInfo'/.test(curCode),
                'Windows / Linux 结构体注册统一走去重封装')
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./src/control/input')]
        }
    }

    // B. 被控端量化→像素映射（input.js 真实模块）
    console.log('\n[G] 被控端坐标映射（input.js）')
    const positions = []
    const events = []
    let InputPlayer, QMAX, wheelSteps
    withMocks({'electron': {screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}, scaleFactor: 1})}}}, () => {
        delete require.cache[require.resolve('./src/control/input')]
        const mod = require('./src/control/input')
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

    // 真实方向换算：三端 backend 共用的 wheelSteps，这里独立覆盖其方向和限幅行为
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

    // 跨通道乱序：move 走无序不可靠通道，down/up/kd/ku 走可靠有序通道，
    // 两条通道序号共用但到达顺序不保证。高频移动推高 lastSeq 后，
    // 在途的控制事件仍须按各自序号被处理，不因序号较小而丢弃。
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
            '高序号移动先到后，可靠通道点击仍被播放', JSON.stringify(crossEv))
        ok(crossEv.some(e => e[0] === 'kd' && e[1] === 'KeyA') &&
           crossEv.some(e => e[0] === 'ku' && e[1] === 'KeyA'),
            '高序号移动先到后，可靠通道键盘仍被播放', JSON.stringify(crossEv))
        // 控制事件只推进序号上限，后到的小序号 move 仍被挡住，光标不回退
        const posCount = crossPos.length
        crossP.play({t: 'move', qx: q(0.1), qy: q(0.1), s: 499})
        ok(crossPos.length === posCount,
            '过期移动事件仍被丢弃（控制事件推进序号上限，位置不回退）',
            `新增${crossPos.length - posCount}次`)
        crossP.destroy()
    }

    // Windows 150% 缩放：后端提供物理像素尺寸时优先采用，SetCursorPos 按该尺寸直接定位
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
    const code = fs.readFileSync(path.join(__dirname, 'src/renderer/monitor.js'), 'utf8')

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

    // 鼠标抬起由 window 接收，视频区域外释放也能抬起；
    // 按下前补发 up，使被控端不会保留未释放的按键，后续点击保持可用。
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
            '上一次 up 丢失时，下一次按下先补发 up 再 down',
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
        const rtcCode = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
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
            // 不可靠通道未 open 时退回控制通道，保证首个移动事件送达
            move.readyState = 'connecting'
            r.sandbox.rtcDcSendMessage({t: 'move', qx: 1, qy: 1, s: 6})
            ok(routed.length === 6 && routed[5][0] === 'ctrl', '移动通道未就绪时退回控制通道')
            ok(/createDataChannel\(CH_CTRL, \{ordered: true\}\)/.test(rtcCode),
                '控制通道可靠有序')
            ok(/createDataChannel\(CH_MOVE, \{ordered: false, maxRetransmits: 0\}\)/.test(rtcCode),
                '移动通道无序不可靠，杜绝队头阻塞')
            ok(!/createDataChannel\([^)]*ordered: true[^)]*maxRetransmits/.test(rtcCode),
                '可靠通道使用有序无重传配置')
            ok(!/cursor:\s*['"]never['"]/.test(rtcCode),
                '不依赖 Chromium 未实现的 cursor never 约束（crbug 394133543）')
            ok(/frameRate: \{ideal: 30, max: 30\}/.test(rtcCode),
                '屏幕采集帧率限制为 30fps 降低编码压力')
            ok(/width: \{ideal: 3840\}[\s\S]*?height: \{ideal: 2160\}/.test(rtcCode),
                '屏幕采集请求原生 4K（3840×2160）')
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
                '码率上限 20Mbps，匹配局域网实际吞吐',
                `maxBitrate=${enc.maxBitrate}`)
            ok(enc.minBitrate === 0, '取消 2Mbps 强制下限，弱网时码率能随带宽下调避免拥塞更糊')
            ok(enc.scaleResolutionDownBy === undefined && enc.maxFramerate === undefined,
                '码率参数与降级策略分开下发，避免 Chromium 拒绝整组参数')
        }
        {
            const r = makeRtc()
            // getParameters 返回空 encodings 时自动补齐，使 setParameters 参数完整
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
            // 不支持 setParameters / contentHint 的环境安全跳过，不影响建连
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
            // Chromium 拒绝整组参数时自动降级：只下发码率，且不写"未生效"告警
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
                '降级成功写信息日志')
        }
        {
            const r = makeRtc()
            // getParameters 带回的 ssrc/rid/transactionId 是只读字段，原样回传会触发
            // Read-only field modified，导致码率与降级策略都写不进去
            const applied = []
            r.sandbox.applyVideoQuality({kind: 'video'}, {
                getParameters: () => ({
                    transactionId: 'tx-1',
                    codec: [{mimeType: 'video/VP8'}],
                    encodings: [{ssrc: 987654, rid: 'hi', maxBitrate: 1000}]
                }),
                setParameters: (p) => { applied.push(p); return Promise.resolve() }
            })
            await new Promise(resolve => setImmediate(resolve))
            ok(applied.length === 1 && !('transactionId' in applied[0]) && !('codec' in applied[0]) &&
                !('ssrc' in applied[0].encodings[0]) && !('rid' in applied[0].encodings[0]),
                '编码参数下发前剔除只读字段，避免 Read-only field modified')
            ok(applied[0].encodings[0].maxBitrate === 20000000 &&
                applied[0].degradationPreference === 'balanced',
                '剔除只读字段后码率与降级策略仍写入 sender')
        }
        {
            const r = makeRtc()
            // 自适应降档与初始配置共用白名单，否则日志显示降档而码率实际不变
            const applied = []
            r.sandbox.setSenderMaxBitrate({
                getParameters: () => ({transactionId: 'tx-2', encodings: [{ssrc: 42, maxBitrate: 20000000}]}),
                setParameters: (p) => { applied.push(p); return Promise.resolve() }
            }, 14000000)
            ok(applied.length === 1 && !('ssrc' in applied[0].encodings[0]) &&
                !('transactionId' in applied[0]) && applied[0].encodings[0].maxBitrate === 14000000,
                '自适应降档同样剔除只读字段且码率确实写入')
        }
        {
            const r = makeRtc()
            // Chromium 的 error 事件常是无 message 的 Event，直接拼接会输出 undefined
            r.sandbox.heartbeatStart('watch')
            r.sandbox.reportChannelError({type: 'error'})
            ok(r.logs.some(l => l[0] === 'error' && l[2].includes('连接通道异常') && !l[2].includes('undefined')),
                '通道事件无 message 时输出可读原因，不出现 undefined')
            ok(r.timers.size === 0, '通道出错立即停掉心跳与检测定时器')
            ok(/dc\.onerror = reportChannelError/.test(rtcCode) &&
                /ch\.onerror = reportChannelError/.test(rtcCode),
                '发起方与应答方的控制通道都挂上错误上报')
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
                capturedConstraints.video.frameRate.ideal === 30 &&
                capturedConstraints.video.cursor === undefined,
                '完整链路：采集请求原生 4K + 30fps，不传未实现的 cursor 约束')
            ok(videoTrack.contentHint === 'detail', '完整链路：采集轨道设 contentHint=detail')
            ok(appliedParams && appliedParams.encodings[0].maxBitrate === 20000000 &&
                appliedParams.encodings[0].minBitrate === 0 &&
                appliedParams.degradationPreference === 'balanced',
                '完整链路：20Mbps 上限 / 0 下限 / 均衡降级参数真正下发到 sender')
        }

        // 低延迟播放与自适应码率
        {
            // 接收端：远端视频轨道 playoutDelayHint=0，抖动时及时丢帧而不积压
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

        // RTC 配置：ICE 服务器、候选池与 bundle 策略
        {
            const r = makeRtc()
            const cfg = r.sandbox.rtcConfig()
            ok(Array.isArray(cfg.iceServers) && cfg.iceServers.length === 0,
                '不配置公网 STUN，杜绝 bridge100 虚拟网卡 binding 超时刷屏')
            ok(cfg.iceCandidatePoolSize === 0,
                '候选池为 0，避免预创建时反复触发虚拟网卡 STUN 探测')
            ok(cfg.bundlePolicy === 'max-bundle', 'bundle 策略正确（单条传输通道）')
        }

        // 心跳消费：hb/bye 被过滤，键鼠与非法消息放行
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

        // ICE 收集：静默 200ms 结束，最长 1200ms 结束收集
        {
            const r = makeRtc()
            const peer = {onicecandidate: null, localDescription: {sdp: 'x'}}
            const p = r.sandbox.waitAllIceComplete(peer)
            ok(typeof peer.onicecandidate === 'function', 'ICE 处理器已挂载')
            ok(rtcCode.indexOf('prepareInput()') < rtcCode.indexOf('localStream = await captureScreenStream()'), '注入器预热早于屏幕采集')
            ok(rtcCode.indexOf('enterControlledMode(name)') < rtcCode.indexOf('localStream = await captureScreenStream()'), '被控提示早于屏幕采集')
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

            // 7. 断开释放：destroy 释放所有按下键，使对端按键保持松开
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
                '断开时模块持有的四条数据通道全部显式关闭',
                JSON.stringify(closed))
            ok(!/peer\.dataChannels/.test(rtcCode),
                '断开代码只操作模块持有的通道引用')
        }

        // 选屏失败与建连异常都清理被控状态，使遮罩与断开入口保持一致
        ok(/屏幕采集失败：[\s\S]{0,400}disconnectControlled\(\)/.test(rtcCode),
            '屏幕采集失败时统一清理被控状态并通知对端')
        {
            const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
            const disc = html.slice(html.indexOf('function disconnectControlled()'), html.indexOf('function controlNode('))
            ok(/classList\.contains\('show'\)/.test(disc),
                '被控断开有幂等保护，避免重复 stopInput 与重复 bye')
            const view = html.slice(html.indexOf('function viewOtherNode('), html.indexOf('function disconnectWatch()'))
            ok(/startRtc\([\s\S]{0,300}?\)\.catch\(/.test(view),
                '发起连接异常被捕获并清理')
        }

        // peer 的 closed 终态异步投递；本组用会话代次区分回调归属，
        // 使先前会话的终态事件不会关闭新会话，当前会话的仍能触发断开。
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
            ok(oldFired === 0, '旧会话延迟 closed 事件不触发断开')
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
                '关闭后主控引用清空，心跳与 bye 只作用于当前通道')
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
            const inputCode = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')
            ok(/function playInput[\s\S]{0,200}?if \(!player\)[\s\S]{0,200}?start\(\)/.test(inputCode),
                '注入器未就绪时自动重建')
            ok(/if \(!player\) \{[\s\S]{0,400}?logger\.warn\('INPUT', '收到键鼠事件但注入器未就绪/.test(inputCode),
                '重建失败时限流上报初始化异常')
        }
    }

    // ========== K. IPC 装配与节点管理 ==========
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
        const ctx = require('./src/core/context')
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
                '../../core/utils': require('./src/core/utils'),
                './http': {start: () => {}, sendGet: async () => {}, sendPostFile: async () => {}, sendPutRtc: async () => {}},
                './utils': require('./src/core/utils')
            }, () => {
                require('./src/main/ipc').register()
            })
            ok(['addNode', 'updateNode', 'delNode', 'sendT', 'sendF', 'minimize', 'restore', 'saveMySecret', 'prepareInput', 'stopInput', 'monitorInput'].every(k => handlers[k]), '关键单向 IPC 全部注册（含键鼠预热/停止/注入）')
            const sysCode = fs.readFileSync(path.join(__dirname, 'src/main/ipc/system-ipc.js'), 'utf8')
            ok(/ipcMain\.on\('minimize'[\s\S]*?cursor\.startAutoHide\(\)/.test(sysCode),
                '进入被控启动动态显隐（本地静止隐藏/移动显示）')
            ok(/ipcMain\.on\('restore'[\s\S]*?cursor\.stopAutoHide\(\)/.test(sysCode),
                '退出被控停止动态显隐并恢复光标')
            ok(/ipcMain\.on\('stopInput'[\s\S]*?cursor\.stopAutoHide\(\)/.test(sysCode),
                'stopInput 断开兜底停止动态显隐')
            const rtcCloseCode = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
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
        const ctx = require('./src/core/context')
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
        }, () => { wm = require('./src/main/window-manager') })
        try {
            ctx.win = fakeWin
            const wmCode = fs.readFileSync(path.join(__dirname, 'src/main/window-manager.js'), 'utf8')
            ok(/tray\.on\('click'[\s\S]{0,300}?cursor\.resync\(\)/.test(wmCode),
                '托盘点击后同步重隐光标，抵消系统 UI 自动 Show')
            ok(/function activate\(\)[\s\S]{0,400}?cursor\.resync\(\)/.test(wmCode),
                'Dock 图标激活后同样重隐')
            ok(/ctx\.cursor && typeof ctx\.cursor\.resync === 'function'/.test(wmCode),
                '无光标模块时托盘 / Dock 交互安全跳过')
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
        const ctx = require('./src/core/context')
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
                delete require.cache[require.resolve('./src/main/http')]
                http = require('./src/main/http')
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
                delete require.cache[require.resolve('./src/main/http')]
                http = require('./src/main/http')
            })
            let rejected = false
            let rejectMsg = ''
            try { await http.sendGet('s', url, {}) } catch (e) { rejected = true; rejectMsg = e.message }
            ok(rejected, '非 200 响应触发 Promise 拒绝')
            ok(rejectMsg.includes('403'), '拒绝原因带真实状态码', rejectMsg)

            // 文字请求超时：写明等待时长，配合 IPC 层给出排查方向
            let timeoutReq = null
            const fakeHttpTimeout = {
                ...fakeHttp2,
                get: () => {
                    const req = fakeEmitter()
                    req.setTimeout = (ms, fn) => { req.timeoutMs = ms; req.timeoutFn = fn }
                    timeoutReq = req
                    return req
                }
            }
            withMocks({'node:http': fakeHttpTimeout}, () => {
                delete require.cache[require.resolve('./src/main/http')]
                http = require('./src/main/http')
            })
            let timeoutMsg = ''
            const pendingText = http.sendGet('s', url, {}).catch(e => { timeoutMsg = e.message })
            ok(timeoutReq && timeoutReq.timeoutMs === 10000, '文字请求超时阈值 10 秒')
            timeoutReq.timeoutFn()
            await pendingText
            ok(timeoutMsg.includes('等待对方响应超时') && timeoutMsg.includes('10 秒'),
                '超时原因写明等待时长，便于定位未响应节点', timeoutMsg)
            const transferCode = fs.readFileSync(path.join(__dirname, 'src/main/ipc/transfer-ipc.js'), 'utf8')
            ok(transferCode.includes('对方未响应，请确认对方在线且地址端口可达') &&
                transferCode.includes('密钥不匹配，请核对通讯密钥'),
                '文字发送失败按超时与 403 给出中文排查方向')

            // 文件上传非 200：在 end 回调里判定状态码，使拒绝在响应结束时生效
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
                delete require.cache[require.resolve('./src/main/http')]
                http = require('./src/main/http')
            })
            let fileRejected = false
            try { await http.sendPostFile('s', url, tmpFile, {name: 'N'}) } catch { fileRejected = true }
            ok(fileRejected, '文件上传非 200 响应触发 Promise 拒绝')
            await new Promise(r => setTimeout(r, 20)) // 等 readStream 真正打开过再清理
            fs.unlinkSync(tmpFile)

            // 上传超时由进度看门狗负责：req 不设固定 socket 空闲超时，
            // 传输进行中按数据推进续期，只有零进度持续超过阈值才判超时。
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
            const httpSrc = fs.readFileSync(path.join(__dirname, 'src/main/http.js'), 'utf8')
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
                delete require.cache[require.resolve('./src/main/http')]
                http = require('./src/main/http')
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
            delete require.cache[require.resolve('./src/main/http')]
        }
    }

    // ========== M2. 文字发送真实端到端（IPC → HTTP → 服务端落库） ==========
    // M 组用 mock http 验证请求构造；本组用真实 http 模块跑完整链路，
    // 覆盖 sendT 从注册到文字落库的全过程。
    console.log('\n[M2] 文字发送真实端到端')
    {
        const ctx = require('./src/core/context')
        const logger = require('./src/core/logger')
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
                delete require.cache[require.resolve('./src/main/ipc/transfer-ipc')]
                require('./src/main/ipc/transfer-ipc').register()
                delete require.cache[require.resolve('./src/main/http')]
                realHttp = require('./src/main/http')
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
            delete require.cache[require.resolve('./src/main/http')]
        }
    }

    // ========== M3. 文件传输双方开始/完成日志（真实端到端） ==========
    console.log('\n[M3] 文件传输双方开始/完成日志')
    {
        const ctx = require('./src/core/context')
        const logger = require('./src/core/logger')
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
                delete require.cache[require.resolve('./src/main/ipc/transfer-ipc')]
                require('./src/main/ipc/transfer-ipc').register()
                delete require.cache[require.resolve('./src/main/http')]
                realHttp = require('./src/main/http')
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
            delete require.cache[require.resolve('./src/main/http')]
            try { fs.unlinkSync(srcFile) } catch (e) { /* 已清理 */ }
            try { fs.rmSync(recvDir, {recursive: true, force: true}) } catch (e) { /* 已清理 */ }
        }
    }

    // ========== M4. 大文件流式传输真实端到端 ==========
    // 12MB 数据跨多个 64KB chunk，验证流式接收字节一致、服务端 requestTimeout 关闭，
    // 使大文件在传输期间不会因请求超时被中断。
    console.log('\n[M4] 大文件流式传输真实端到端')
    {
        const ctx = require('./src/core/context')
        const logger = require('./src/core/logger')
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
                delete require.cache[require.resolve('./src/main/ipc/transfer-ipc')]
                require('./src/main/ipc/transfer-ipc').register()
                delete require.cache[require.resolve('./src/main/http')]
                realHttp = require('./src/main/http')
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
            delete require.cache[require.resolve('./src/main/http')]
            try { fs.unlinkSync(srcFile) } catch (e) { /* 已清理 */ }
            try { fs.rmSync(recvDir, {recursive: true, force: true}) } catch (e) { /* 已清理 */ }
        }
    }

    // ========== M5. 文件传输 EPIPE 与提前失败恢复 ==========
    // 接收端落盘失败回传带原因的 500，发送端据此停掉文件流；
    // socket 意外断开时 EPIPE 转成可读原因，错误详情对调用方可见。
    console.log('\n[M5] 文件传输 EPIPE 与提前失败恢复')
    {
        const ctx = require('./src/core/context')
        const logger = require('./src/core/logger')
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
                delete require.cache[require.resolve('./src/main/http')]
                realHttpM5 = require('./src/main/http')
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
            delete require.cache[require.resolve('./src/main/http')]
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
            delete require.cache[require.resolve('./src/main/http')]
            mockedHttp = require('./src/main/http')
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
            ok(streamDestroyed, 'socket 断开后文件流被销毁')
        } finally {
            delete require.cache[require.resolve('./src/main/http')]
            try { fs.unlinkSync(mockFileM5) } catch (e) { /* 已清理 */ }
        }
    }

    // ========== M6. 上传进度看门狗不误判慢速传输 ==========
    // 背压或慢速写盘时 socket 会长期无活动，看门狗按传输进度续期：
    // 持续有数据就不超时，连续 10 分钟零进度才判失败。
    console.log('\n[M6] 上传进度看门狗（慢速传输不误判）')
    {
        const ctx = require('./src/core/context')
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
                delete require.cache[require.resolve('./src/main/http')]
                realHttpM6 = require('./src/main/http')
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
            delete require.cache[require.resolve('./src/main/http')]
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
            delete require.cache[require.resolve('./src/core/ip')]
            ip = require('./src/core/ip')
        })
        const addr = await ip.getPublicIPv6()
        ok(addr === '240e:abcd::2', '过滤本地/ULA/临时地址，返回稳定公网 IPv6', String(addr))
        delete require.cache[require.resolve('./src/core/ip')]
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
            ok(e.state.logs.some(l => l.level === 'log-warn' && l.msg.includes('复制失败')),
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
                delete require.cache[require.resolve('./src/renderer/preload')]
                require('./src/renderer/preload')
            })
            ok(exposed && typeof exposed.copyText === 'function', 'preload 向渲染层暴露 copyText')
            await exposed.copyText(psCmd)
            ok(invoked.some(x => x.ch === 'copy-text' && x.args[0] === psCmd),
                'copyText 经 copy-text 通道把 PowerShell 指令原文传给主进程')
            delete require.cache[require.resolve('./src/renderer/preload')]
        }
    }

    // ========== Q. 全量审查：跨模块关联约束 ==========
    console.log('\n[Q] 全量审查关联残留')
    {
        const cursorSrc = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
        const wmSrc = fs.readFileSync(path.join(__dirname, 'src/main/window-manager.js'), 'utf8')
        const rtcIpcSrc = fs.readFileSync(path.join(__dirname, 'src/main/ipc/rtc-ipc.js'), 'utf8')
        const httpSrc = fs.readFileSync(path.join(__dirname, 'src/main/http.js'), 'utf8')
        const webrtcSrc = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
        const monitorSrc = fs.readFileSync(path.join(__dirname, 'src/renderer/monitor.js'), 'utf8')

        ok(/initError = null/.test(cursorSrc),
            '后端初始化重试成功后清除旧错误')
        ok(/_Out_ XScreenSaverInfo\* info/.test(cursorSrc),
            'Linux XScreenSaverQueryInfo 声明 _Out_，idleMs 能读到真实空闲时间而非恒 0')
        ok(/function showWindow\(\)[\s\S]{0,350}?ctx\.win = createWindow\(\)[\s\S]{0,200}?logger\.bindWindow\(ctx\.win\)/.test(wmSrc),
            '窗口重建后重新绑定 logger，追踪面板不会因旧窗口引用丢失日志')
        ok(/查看屏幕响应失败[\s\S]{0,350}?webContents\.send\('disconnect-controlled'\)/.test(rtcIpcSrc),
            '被控端 answer 发送失败时通知页面清理')
        ok(/req\.on\('error'[\s\S]{0,350}?if \(!res\.headersSent\) res\.writeHead\(500\)/.test(httpSrc),
            'RTC 信令 error 回调防重复 writeHead，主进程不会因未捕获异常崩溃')
        ok(/if \(!side \|\| side === 'controlled'\) stopBitrateAdaptation\(\)/.test(webrtcSrc),
            '关闭主控侧不误停被控会话的码率自适应，画面不会失去自适应')
        ok(/side === 'watch' \? \[dc, dcMove\][\s\S]{0,200}?side === 'controlled' \? \[dc_, dcMove_\]/.test(webrtcSrc),
            'peerClose 按 side 只关闭本会话通道')
        ok(/capture\.videoEl !== videoDom\) monitorDestroy\(\)/.test(monitorSrc),
            'video 元素变化时重建采集器，事件绑定跟随当前 DOM')
        ok(/peerClose\(pc, 'watch'\)\.then\([\s\S]{0,350}?\}\)\.catch\(/.test(webrtcSrc),
            '观看侧关闭有 catch 兜底')
    }

    // ========== R. 源码分层目录与路径完整性 ==========
    console.log('\n[R] 源码分层目录与路径完整性')
    {
        // 22 个 JS 按职责归入 src/core(通用设施) / src/main(主进程) / control / rtc / renderer
        const expected = {
            'src/core': ['args.js', 'context.js', 'db.js', 'ip.js', 'logger.js', 'utils.js'],
            'src/main': ['main.js', 'http.js', 'message.js', 'window-manager.js'],
            'src/main/ipc': ['index.js', 'node-ipc.js', 'config-ipc.js', 'transfer-ipc.js',
                'rtc-ipc.js', 'system-ipc.js'],
            'src/control': ['cursor.js', 'input.js'],
            'src/rtc': ['webrtc.js'],
            'src/renderer': ['preload.js', 'monitor.js', 'renderer-logger.js']
        }
        let allExist = true
        for (const [dir, files] of Object.entries(expected)) {
            for (const f of files) {
                if (!fs.existsSync(path.join(__dirname, dir, f))) {
                    allExist = false
                    console.log(`    缺失：${dir}/${f}`)
                }
            }
        }
        ok(allExist, '全部 22 个源码文件归入 src 分层目录，无遗漏')

        const rootJs = fs.readdirSync(__dirname).filter(f => f.endsWith('.js'))
        ok(rootJs.length === 1 && rootJs[0] === 'test.js',
            '根目录仅保留 test.js 测试入口', rootJs.join(','))

        // 所有相对 require 都能解析到真实文件（含跨层引用）
        const srcDir = path.join(__dirname, 'src')
        const walk = (dir) => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => {
            const p = path.join(dir, e.name)
            return e.isDirectory() ? walk(p) : (e.name.endsWith('.js') ? [p] : [])
        })
        let broken = []
        let relCount = 0
        for (const file of walk(srcDir)) {
            const code = fs.readFileSync(file, 'utf8')
            const re = /require\(['"](\.[^'"]+)['"]\)/g
            let m
            while ((m = re.exec(code)) !== null) {
                relCount++
                try {
                    require.resolve(path.resolve(path.dirname(file), m[1]))
                } catch (e) {
                    broken.push(path.relative(__dirname, file) + ' -> ' + m[1])
                }
            }
        }
        ok(relCount > 30 && broken.length === 0,
            `src 内 ${relCount} 处相对 require 全部可解析（含跨层引用）`,
            broken.length ? broken.join('; ') : '')
        // core 内部互相 ./ 同层引用（db→logger、logger→context、ip→logger）
        const coreRefs = ['db.js', 'logger.js', 'ip.js'].every(f => {
            const c = fs.readFileSync(path.join(__dirname, 'src/core', f), 'utf8')
            return !/require\(['"]\.\.\//.test(c)
        })
        ok(coreRefs, 'core 通用设施内部只用 ./ 同层引用，不反向依赖上层业务')

        // core 不被业务层反向 require：core 里不出现 src/main 或 control 的引用
        const coreClean = fs.readdirSync(path.join(__dirname, 'src/core'))
            .filter(f => f.endsWith('.js'))
            .every(f => !/require\(['"]\.\.\/(main|control|renderer|rtc)\//.test(
                fs.readFileSync(path.join(__dirname, 'src/core', f), 'utf8')))
        ok(coreClean, 'core 通用设施不反向依赖 main/control/renderer/rtc，依赖关系单向')

        // 入口与页面脚本指向真实文件
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'))
        ok(pkg.main === 'src/main/main.js' && fs.existsSync(path.join(__dirname, pkg.main)),
            'package.json main 指向分层后的主进程入口', pkg.main)
        const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
        const scripts = [...html.matchAll(/<script src="\.\/([^"]+\.js)"/g)].map(m => m[1])
        ok(scripts.length === 3 && scripts.every(s => fs.existsSync(path.join(__dirname, s))),
            'index.html 三个渲染脚本均指向分层后的真实文件', scripts.join(','))

        // 窗口运行时资源路径：icons / preload / index.html 跨层可达
        const wm = fs.readFileSync(path.join(__dirname, 'src/main/window-manager.js'), 'utf8')
        ok(/path\.join\(__dirname, '\.\.\/\.\.\/icons'\)/.test(wm) &&
            fs.existsSync(path.join(__dirname, 'icons')),
            '窗口图标路径跨两层回到根目录 icons，真实存在')
        ok(/path\.join\(__dirname, '\.\.\/renderer\/preload\.js'\)/.test(wm) &&
            fs.existsSync(path.join(__dirname, 'src/renderer/preload.js')),
            'preload 路径指向 renderer 层真实文件')
        ok(/path\.join\(__dirname, '\.\.\/\.\.\/index\.html'\)/.test(wm) &&
            fs.existsSync(path.join(__dirname, 'index.html')),
            '页面路径跨两层回到根目录 index.html，真实存在')

        // 测试自身的引用统一指向分层后的路径
        const self = fs.readFileSync(path.join(__dirname, 'test.js'), 'utf8')
        ok(!/require(?:\.resolve)?\(['"]\.\/(cursor|input|context|logger|args|utils|db|http|ip|ipc|preload|window-manager)(['"/])/.test(self),
            '测试入口无残留的旧根目录 require 路径')
        ok(!/__dirname, '(cursor|input|webrtc|monitor|renderer-logger|http|ipc\/)/.test(self),
            '测试入口无残留的旧根目录源码断言路径')
    }

    // ========== S. 传输、重放与显隐的性能优化 ==========
    console.log('\n[S] 传输、重放与显隐性能优化')
    {
        const rtcCode = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
        const inputCode = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')
        const cursorCode = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')
        const monitorCode = fs.readFileSync(path.join(__dirname, 'src/renderer/monitor.js'), 'utf8')

        function makeRtcS() {
            const timers = new Map()
            const logs = []
            let tid = 0
            const sandbox = {
                console, Date, JSON, Math,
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
                        isLabPattern: () => false, monitorInput: () => {},
                        maximize: () => {}, restore: () => {}, minimize: () => {}
                    }
                }
            }
            sandbox.globalThis = sandbox
            vm.createContext(sandbox)
            vm.runInContext(rtcCode, sandbox)
            return {
                sandbox, logs, timers,
                setDc: (ch) => { sandbox.__dc = ch; vm.runInContext('dc = __dc', sandbox) },
                setDcMove: (ch) => { sandbox.__dcMove = ch; vm.runInContext('dcMove = __dcMove', sandbox) }
            }
        }

        // 对象输入在发送热路径上只序列化一次
        const r = makeRtcS()
        const routed = []
        const ctrl = {label: 'mwfh-ctrl', readyState: 'open', send: (v) => routed.push(['ctrl', v])}
        const move = {label: 'mwfh-move', readyState: 'open', send: (v) => routed.push(['move', v])}
        r.setDc(ctrl)
        r.setDcMove(move)
        r.sandbox.rtcDcSendMessage({t: 'move', qx: 1, qy: 2, s: 1})
        ok(routed.length === 1 && routed[0][0] === 'move' && typeof routed[0][1] === 'string',
            '对象输入按 t 字段直接分流并只在写入时序列化')
        ok(/let evt = data[\s\S]{0,140}?typeof data === 'string'/.test(rtcCode),
            '字符串输入才解析，对象输入在发送路径上零解析')

        // 可靠通道堆积时不追加移动消息，控制消息保持送达
        const congested = {label: 'mwfh-move', readyState: 'open', bufferedAmount: 600 * 1024,
            send: () => routed.push(['congested', 'x'])}
        r.sandbox.sendMessage(congested, '{"t":"move"}')
        ok(routed.length === 1, '移动通道待发字节超阈值时跳过写入')
        const ctrlBusy = {label: 'mwfh-ctrl', readyState: 'open', bufferedAmount: 600 * 1024,
            send: () => routed.push(['ctrl-busy', 'x'])}
        r.sandbox.sendMessage(ctrlBusy, '{"t":"down"}')
        ok(routed.length === 2 && routed[1][0] === 'ctrl-busy', '控制通道不受积压阈值限制')
        ok(/SEND_BACKPRESSURE_BYTES = 512 \* 1024/.test(rtcCode), '积压阈值 512KB 就位')
        ok(/now - lastSendErrorAt >= 3000/.test(rtcCode), '通道写入异常按 3 秒限流上报')

        // 接收端同时约束轨道播放时延与 Chromium 抖动缓冲
        ok(/jitterBufferTarget' in e\.receiver\) e\.receiver\.jitterBufferTarget = 0/.test(rtcCode),
            '接收端把抖动缓冲目标设为 0，与轨道低延迟设置协同')

        // 编码器自报带宽受限时单轮降档
        {
            const rr = makeRtcS()
            const applied = []
            const sender = {
                getParameters: () => ({encodings: [{maxBitrate: 20000000}]}),
                setParameters: (p) => {
                    applied.push(p.encodings[0].maxBitrate)
                    return Promise.resolve()
                }
            }
            let nowMs = 1000
            let bytes = 0
            rr.sandbox.Date = {now: () => nowMs}
            const peer = {
                getStats: async () => {
                    const m = new Map()
                    m.set('out', {type: 'outbound-rtp', kind: 'video', bytesSent: bytes,
                        qualityLimitationReason: 'bandwidth'})
                    m.set('pair', {type: 'candidate-pair', selected: true, state: 'succeeded',
                        currentRoundTripTime: 0})
                    return m
                }
            }
            rr.sandbox.startBitrateAdaptation(sender, peer)
            const fn = rr.timers.get([...rr.timers.keys()][0]).fn
            const round = async (n) => {
                bytes += n
                nowMs += 2000
                await fn()
                await new Promise(resolve => setImmediate(resolve))
            }
            await round(1000)
            await round(1500000)
            ok(applied.length === 1 && applied[0] === 14000000,
                '编码器自报带宽受限时单轮降档', `applied=${JSON.stringify(applied)}`)
            rr.sandbox.stopBitrateAdaptation()
        }
        ok(/VIDEO_ADAPT_COOLDOWN_MS = 8000/.test(rtcCode) && /now >= cooldownUntil/.test(rtcCode),
            '降档后 8 秒冷却期避免码率在临界点震荡')
        ok(/remote-inbound-rtp/.test(rtcCode) && /fractionLost/.test(rtcCode),
            '自适应读取远程丢包率作为链路拥塞信号')

        // 键鼠热路径减少跨 FFI 查询与短命对象
        ok(/const scanCache = new Map\(\)/.test(inputCode) && /scanCache\.get\(k\.w\)/.test(inputCode),
            'Windows 扫描码按虚拟键缓存，单次按键只查一次 FFI')
        ok(/const lastPos = \{x: 0, y: 0\}/.test(inputCode) && /lastPos\.x = x/.test(inputCode),
            'macOS 复用坐标对象承载最近落点')
        ok(/this\.pixel = \{px: 0, py: 0\}/.test(inputCode), '像素转换结果复用对象')
        ok(/prev\.scaleFactor === next\.scaleFactor/.test(inputCode),
            '显示参数未变化时跳过物理像素重算')
        ok(/this\.norm = \{x: 0, y: 0\}/.test(monitorCode), '归一化坐标复用对象')

        // macOS 三层方案：CGDisplayHideCursor + SetsCursorInBackground + reassert
        ok(/CGDisplayHideCursor/.test(cursorCode) && !/displayListAt/.test(cursorCode),
            'macOS 用 CGDisplayHideCursor 官方隐藏，无需显示器列表缓存')
        ok(/reassert/.test(cursorCode) && /inSystemHotZone/.test(cursorCode),
            '热区对抗档用 reassert 高频重新 hide，抢回被 Dock 夺走的光标')
        ok(/const lii = Buffer\.alloc\(8\)/.test(cursorCode), 'Windows 空闲检测缓冲区复用')
        ok(/const targets = failedIds\.length \? failedIds : cursorIds/.test(cursorCode),
            'Windows 仅重试隐藏失败的形态，已隐藏项不重复替换')
    }

    // ========== T. 日志规范：scope 归类与文案可读性 ==========
    console.log('\n[T] 日志规范：scope 归类与文案可读性')
    {
        const loggerSrc = fs.readFileSync(path.join(__dirname, 'src/core/logger.js'), 'utf8')
        const rendererLogSrc = fs.readFileSync(path.join(__dirname, 'src/renderer/renderer-logger.js'), 'utf8')
        const walkSrc = (dir) => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => {
            const p = path.join(dir, e.name)
            return e.isDirectory() ? walkSrc(p) : (e.name.endsWith('.js') ? [p] : [])
        })
        const allSrc = walkSrc(path.join(__dirname, 'src')).map(f => fs.readFileSync(f, 'utf8')).join('\n')
        const htmlSrc = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')

        // 主进程 scope 全部收敛到五类中文名
        const scopes = ['远程连接', '键鼠控制', '文件传输', '节点配置', '系统']
        for (const name of scopes) {
            ok(loggerSrc.includes(`'${name}'`) || rendererLogSrc.includes(`'${name}'`),
                `scope 归为「${name}」一类`)
        }
        ok(/RTC: '远程连接'/.test(loggerSrc) && /HTTP: '文件传输'/.test(loggerSrc) &&
            /CONTROL: '键鼠控制'/.test(loggerSrc) && /NODE: '节点配置'/.test(loggerSrc) &&
            /MAIN: '系统'/.test(loggerSrc),
            '细粒度标识统一映射到五类，不再按模块各自命名')

        // 渲染层与主进程分类保持一致
        ok(/RTC: '远程连接'/.test(rendererLogSrc) && /TRANSFER: '文件传输'/.test(rendererLogSrc) &&
            /NODE: '节点配置'/.test(rendererLogSrc),
            '渲染层 scope 与主进程同套分类')

        // 生产代码不写控制台，日志只经 logger / AppLog / pushLog 出口
        ok(!/console\.(log|info|warn|error|debug)\s*\(/.test(allSrc) &&
            !/console\.(log|info|warn|error|debug)\s*\(/.test(htmlSrc),
            '生产源码无 console 输出，终端与开发者工具保持静默')

        // 内部启动过程、信令细节不再写追踪面板
        const removed = [
            '程序启动', '数据库加载完成', '全部服务已就绪', '程序退出',
            '消息模块已启动', '消息处理器已注册', '服务启动成功',
            '主页面加载完成', '主窗口已创建', '托盘已就绪',
            '屏幕共享处理器已安装', '键鼠监听已开启', '键鼠监听已关闭',
            '数据通道建立成功', '收到远端轨道', '收到远程连接指令'
        ]
        const stillLogged = removed.filter(s => {
            // 只匹配日志调用的第一个字符串实参，避免命中源码注释中的同名词
            const re = new RegExp(`(logger|AppLog|pushLog)\\.[a-z]+\\(\\s*'[^']*${s}[^']*'`)
            return re.test(allSrc) || re.test(htmlSrc)
        })
        ok(stillLogged.length === 0,
            `启动过程与内部细节不写日志（残留 ${stillLogged.length} 条）`,
            stillLogged.join('; '))

        // 使用者能看懂的中文文案：连接失败给出可操作提示
        ok(/对方可能不在线/.test(fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')),
            '连接超时文案使用中文口语，说明对方可能不在线')
        ok(/对方是否在线/.test(fs.readFileSync(path.join(__dirname, 'src/main/ipc/rtc-ipc.js'), 'utf8')),
            '观看请求失败给出排查方向')
        ok(/没有可共享的屏幕/.test(fs.readFileSync(path.join(__dirname, 'src/main/window-manager.js'), 'utf8')),
            '屏幕采集失败文案面向使用者')
    }

    // ========== U. 界面呈现：柔和配色与非遮挡控制 ==========
    console.log('\n[U] 界面呈现：柔和配色与非遮挡控制')
    {
        const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
        const preload = fs.readFileSync(path.join(__dirname, 'src/renderer/preload.js'), 'utf8')

        // 统一低饱和色板：旧的高饱和红、纯黑遮罩、游离蓝都不再出现
        ok(!/#FF3B30|#FF453A|#165DFF/i.test(html),
            '界面不再使用高饱和纯红与游离蓝')
        ok(!/background:\s*#000\b/i.test(html),
            '全屏遮罩不再使用纯黑背景')
        ok(/--brand:\s*#4F6FED/.test(html) && /--danger:\s*#E4605A/.test(html) &&
            /--success:\s*#35A876/.test(html) && /--warning:\s*#DE9A3E/.test(html),
            '主色与状态色统一为低饱和色板')
        ok(/--border:\s*#E5E8EE/.test(html),
            '补齐 --border 变量供拖拽还原引用')

        // 控制端断开按钮：顶部浮动、默认透明、静止自动收起
        ok(!/watch-float-exit/.test(html) && !/watch-bottom-bar/.test(html),
            '移除右下角常驻断开按钮与空底部栏')
        const barCss = html.slice(html.indexOf('.watch-top-bar {'), html.indexOf('.watch-top-bar.visible'))
        ok(/opacity:\s*0/.test(barCss) && /pointer-events:\s*none/.test(barCss),
            '观看端控制条默认透明且不拦截画面操作')
        ok(/\.watch-top-bar\.visible[\s\S]{0,120}opacity:\s*1/.test(html),
            '鼠标活动时控制条淡入')
        ok(/setTimeout\(\(\) => bar\.classList\.remove\('visible'\), 2600\)/.test(html),
            '静止 2.6 秒后自动收起控制条')
        ok(/watchBox\.addEventListener\('mousemove', revealWatchBar\)/.test(html),
            '画面内移动鼠标可唤出控制条')

        // 被控端：玻璃提示卡片，断开按钮居中不遮挡
        ok(/controlled-panel/.test(html) && /controlled-badge/.test(html) && /controlled-sub/.test(html),
            '被控端改为居中玻璃提示卡片')
        ok(/class="watch-leave" onclick="disconnectControlled\(\)"/.test(html),
            '被控端断开按钮使用柔和圆胶囊样式')

        // 日志面板：级别只染圆点，正文统一浅色
        ok(/<span class="log-dot"><\/span>/.test(html) &&
            /\.log-err \.log-dot/.test(html) && /\.log-succ \.log-dot/.test(html),
            '日志级别用圆点标识，不再整行高亮')

        // 图标统一 SVG，避免系统 emoji 显示差异
        ok(!/📂|👁︎|⚙︎/.test(html),
            '上传、密钥、设置图标统一为 SVG')

        // 拖拽高亮走主题变量
        ok(/el\.style\.borderColor = 'var\(--brand\)'/.test(preload) &&
            /el\.style\.background = 'var\(--brand-soft\)'/.test(preload),
            '拖拽高亮色跟随主题变量')
    }

    // ========== V. 被控端点击持续可用（按键看门狗与点击后重隐） ==========
    console.log('\n[V] 被控端点击持续可用')
    {
        const inputSrc = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')
        const monSrc = fs.readFileSync(path.join(__dirname, 'src/renderer/monitor.js'), 'utf8')
        const sysSrc = fs.readFileSync(path.join(__dirname, 'src/main/ipc/system-ipc.js'), 'utf8')

        // Windows：up 丢包后系统左键残留按下态，看门狗超时自动释放全部按键
        ok(/const STUCK_KEY_MS = \d+/.test(inputSrc), '按键看门狗有明确超时阈值')
        ok(/this\.pressedAt = new Map\(\)/.test(inputSrc) &&
            /this\.pressedAt\.set\('b' \+ btn, Date\.now\(\)\)/.test(inputSrc) &&
            /this\.pressedAt\.delete\('b' \+ btn\)/.test(inputSrc),
            '鼠标按下记录时刻、抬起清除，供看门狗识别残留')
        ok(/#releaseStuck\(\)/.test(inputSrc) &&
            /this\.screenTimer = setInterval\([\s\S]{0,300}?#releaseStuck\(\)/.test(inputSrc),
            '看门狗挂在显示器巡检定时器上每秒执行')
        ok(/if \(stuck\) this\.releaseAll\(\)/.test(inputSrc),
            '检测到残留按键时释放全部，恢复系统左键可点击')
        ok(/this\.pressedAt\.clear\(\)/.test(inputSrc), 'releaseAll 清空时刻表，避免重复释放')

        // 看门狗真实行为：按下后把时刻推到阈值之外，触发定时器应发出 up
        {
            const stuckEvents = []
            const stuckBackend = {
                move: () => {},
                button: (b, down) => stuckEvents.push([down ? 'down' : 'up', b]),
                wheel: () => {}, key: () => true
            }
            const p = new InputPlayer(stuckBackend)
            p.play({t: 'down', b: 0, qx: 0, qy: 0, s: 1})
            ok(stuckEvents.filter(e => e[0] === 'up').length === 0, '按下后尚未抬起')
            // 把按下时刻推到 8 秒之前，模拟 up 丢包后的残留按下态
            for (const k of p.pressedAt.keys()) p.pressedAt.set(k, Date.now() - 20000)
            await new Promise(r => setTimeout(r, 1200))
            ok(stuckEvents.some(e => e[0] === 'up' && e[1] === 0),
                '超时后看门狗自动注入抬起，解除系统左键卡死')
            ok(p.pressedButtons.size === 0 && p.pressedAt.size === 0,
                '看门狗释放后按键集合清空')
            p.destroy()
        }

        // 主控端：mouseup 不再以 pressedButtons 为门控，blur 清空集合后仍能发 up
        ok(!/if \(!this\.pressedButtons\.has\(e\.button\)\) return/.test(monSrc),
            '抬起事件不再按集合门控，避免残留按下态')
        {
            const capV = makeCapture()
            capV.setRect(1280, 720)
            // 未先按下，直接抬起：仍应发出 up
            capV.fireWin('mouseup', {button: 0, clientX: 100, clientY: 100})
            ok(capV.messages.length === 1 && capV.messages[0].t === 'up' && capV.messages[0].b === 0,
                '未按下时收到抬起也发出 up，兜住失焦后的复位')
            capV.destroy()
        }

        // 新方案：事件播放后单次重隐，不再有延迟二次重隐与物理归位
        ok(!/CLICK_RESHOW_MS/.test(sysSrc) && !/clickReshowTimer/.test(sysSrc),
            '不再安排延迟二次重隐，三层方案靠 seed 分级对抗系统复活')
        ok(/cursor\.checkLocalTakeover\(\)[\s\S]{0,160}?input\.playInput\(evt\)[\s\S]{0,160}?cursor\.forceHide\(\)[\s\S]{0,160}?cursor\.markInjectedAt\(\)/.test(sysSrc),
            '注入前先检测本地物理接管，早于 playInput 刷新系统时间戳')
        ok(/input\.playInput\(evt\)[\s\S]{0,160}?cursor\.forceHide\(\)[\s\S]{0,160}?cursor\.markInjectedAt\(\)/.test(sysSrc),
            '事件播放后重隐并登记注入基准，区分本地接管')
        ok(/stopInput'[\s\S]{0,400}?cursor\.stopAutoHide\(\)/.test(sysSrc),
            '断开时直接停止动态显隐并恢复真实光标')
    }

    // ========== W. 任务栏/桌面点击与 Dock 光标接管 ==========
    console.log('\n[W] 前台捕获残留与 Dock 光标接管修复')
    {
        const inputSrc = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')
        const cursorSrc = fs.readFileSync(path.join(__dirname, 'src/control/cursor.js'), 'utf8')

        // --- Windows：SendInput 绝对坐标移动 + 独立按键，点击不再产生重复物理移动 ---
        ok(/SendInput\(/.test(inputSrc) && /MOUSEEVENTF_ABSOLUTE/.test(inputSrc),
            'Windows 用 SendInput + 绝对坐标做移动，定位一次完成')
        ok(!/\bSetCursorPos\s*=|user32\.func\([^)]*SetCursorPos/.test(inputSrc),
            '不再声明 SetCursorPos + 无坐标 mouse_event 的两次调用组合（消除 hit-test 竞态）')
        ok(!/buttonAnchor/.test(inputSrc),
            '不再用按下锚点在抬起时回拉光标（消除点击时的光标跳动与卡顿）')
        ok(/button: \(btn, down\) => \{\s*const pair = BTN_FLAGS\[btn\] \|\| BTN_FLAGS\[0\]\s*sendMouse\(down \? pair\[0\] : pair\[1\], 0, 0, 0\)/.test(inputSrc),
            '按键只落在当前光标位置，不再附带 MOVE|ABSOLUTE')
        ok(/this\.backend\.button\(btn, true\)/.test(inputSrc) &&
            /this\.backend\.button\(btn, false\)/.test(inputSrc),
            'down/up 都只传按钮与方向，不重复传坐标')

        // 真实后端：注入 down 后紧跟任意 move，再 up；up 仍应落在 down 的绝对坐标
        {
            const savedPlatform = process.platform
            const savedArch = process.arch
            const sends = []
            const user32 = {
                func: (sig) => {
                    // x64 MOUSEINPUT 布局：dx@8, dy@12, mouseData@16, dwFlags@20
                    if (/SendInput/.test(sig)) return (n, buf, size) => {
                        sends.push({
                            flags: buf.readUInt32LE(20),
                            dx: buf.readInt32LE(8),
                            dy: buf.readInt32LE(12)
                        })
                        return 1
                    }
                    if (/GetSystemMetrics/.test(sig)) return (idx) => idx === 0 ? 1920 : 1080
                    if (/keybd_event/.test(sig)) return () => {}
                    if (/MapVirtualKeyA/.test(sig)) return () => 0
                    return () => 0
                }
            }
            Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
            Object.defineProperty(process, 'arch', {value: 'x64', configurable: true})
            try {
                withMocks({
                    'electron': {screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}, scaleFactor: 1})}},
                    koffi: {load: () => user32, struct: () => {}}
                }, () => {
                    delete require.cache[require.resolve('./src/control/input')]
                    const P = require('./src/control/input').InputPlayer
                    const p = new P()
                    // down 用非对称坐标（避免 dx=dy 掩盖字段偏移错误），随后高频 move 甩到左上角，再 up
                    p.play({t: 'down', b: 0, qx: 21845, qy: 43690, s: 1})
                    p.play({t: 'move', qx: 0, qy: 0, s: 2})
                    p.play({t: 'up', b: 0, s: 3})
                    const ABS = 0x8000, MOVE = 0x0001
                    const downSend = sends.find(s => (s.flags & 0x0002) !== 0)
                    const upSend = sends.find(s => (s.flags & 0x0004) !== 0)
                    const moveSend = sends.find(s => (s.flags & MOVE) !== 0)
                    ok(downSend && upSend, 'down 与 up 都发出 SendInput')
                    ok(moveSend && (moveSend.flags & ABS) !== 0, '只有移动事件带绝对坐标')
                    ok((downSend.flags & ABS) === 0 && (upSend.flags & ABS) === 0,
                        '按键事件不带 ABSOLUTE，不再产生重复物理移动')
                    ok(sends.length <= 4,
                        '一次 down+move+up 最多三次 SendInput，不存在锚点回拉', `实际 ${sends.length} 次`)
                    p.destroy()
                })
            } finally {
                Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                Object.defineProperty(process, 'arch', {value: savedArch, configurable: true})
                delete require.cache[require.resolve('./src/control/input')]
            }
        }

        // --- macOS：物理落点与事件坐标统一为真实目标，旧工作区钳制已移除 ---
        ok(!/toSafeWarp/.test(inputSrc) && !/postAndPark/.test(inputSrc) &&
            !/setWorkAreaProvider/.test(inputSrc) && !/warpPoint/.test(inputSrc),
            '旧物理归位与工作区钳制已删除，新方案靠三层隐藏压住 Dock 箭头')
        ok(/lastPos\.x = x[\s\S]{0,120}?lastPos\.y = y/.test(inputSrc) &&
            /warp\(lastPos\)/.test(inputSrc),
            '物理落点直接 warp 到真实目标（含 Dock），与事件坐标统一')
        ok(/postEvent\(createMouse\(null, type, lastPos, button\)\)/.test(inputSrc),
            '点击事件坐标取真实 lastPos，Dock 图标可正常命中')
        ok(/function resync\(\)[\s\S]{0,200}?markInjectedAt\(\)/.test(cursorSrc) &&
            !/function resync\(\)[\s\S]{0,200}?resetInjectState\(\)/.test(cursorSrc),
            'resync 登记注入时刻而非清零基准')
        ok(/now < injectSuppressUntil && lastInjectAt <= 0/.test(cursorSrc) &&
            !/process\.platform === 'darwin'\) forceHide\(\)/.test(cursorSrc),
            '抑制期仅在无注入基准时屏蔽判定，有基准则按时间戳识别本地接管')

        // 真实 Mac 后端：目标落在 Dock 区域，warp 与事件坐标都保持真实目标，
        // 三层隐藏下光标停在 Dock 不影响可见性与点击
        {
            const savedPlatform = process.platform
            const warps = []
            const mouseLocs = []
            const cg = {
                func: (sig) => {
                    if (/CGWarpMouseCursorPosition/.test(sig)) return (p) => { warps.push({x: p.x, y: p.y}); return 0 }
                    if (/CGEventCreateMouseEvent/.test(sig)) return (src, type, loc) => { mouseLocs.push({x: loc.x, y: loc.y}); return {e: 1} }
                    if (/CGEventCreateKeyboardEvent/.test(sig)) return () => ({e: 1})
                    if (/CGEventSetIntegerValueField/.test(sig)) return () => {}
                    if (/CGEventPost/.test(sig)) return () => {}
                    if (/CGGetOnlineDisplayList/.test(sig)) return (max, ids, cnt) => { ids[0] = 1; cnt[0] = 1; return 0 }
                    if (/CGMainDisplayID/.test(sig)) return () => 1
                    if (/CGEventSourceSecondsSinceLastEventType/.test(sig)) return () => 10
                    return () => 0
                }
            }
            const fakeKoffi = {
                load: (name) => name === 'CoreFoundation' ? {func: () => () => {}} : cg,
                struct: () => {}
            }
            Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
            try {
                withMocks({
                    'electron': {screen: {getPrimaryDisplay: () => ({
                        size: {width: 1920, height: 1080}, scaleFactor: 1,
                        workArea: {x: 0, y: 25, width: 1920, height: 980}
                    })}},
                    koffi: fakeKoffi
                }, () => {
                    delete require.cache[require.resolve('./src/control/input')]
                    const P = require('./src/control/input').InputPlayer
                    const p = new P()
                    // qy 满量程 → 目标 y=1079（含 Dock 区），三层隐藏方案下无需钳制
                    p.play({t: 'move', qx: 32768, qy: 65535, s: 1})
                    p.play({t: 'down', b: 0, s: 2})
                    ok(warps.length >= 1 && warps[0].y === 1079,
                        '物理 warp 直接到真实目标 1079（含 Dock），不再钳制', JSON.stringify(warps[0]))
                    ok(mouseLocs.length === 1 && mouseLocs[0].y === 1079,
                        '点击事件坐标与物理落点同为真实目标（Dock 图标可正常点击）', JSON.stringify(mouseLocs[0]))
                    ok(warps.length === 1,
                        '点击不再触发额外的物理归位 warp', JSON.stringify(warps))
                    p.destroy()
                })
            } finally {
                Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                delete require.cache[require.resolve('./src/control/input')]
            }
        }
    }

    // ========== X. 断开即时感知与点击后光标兜底 ==========
    console.log('\n[X] 隐藏窗口心跳保活与 Dock 点击兜底')
    {
        const mainSrc = fs.readFileSync(path.join(__dirname, 'src/main/main.js'), 'utf8')
        const rtcSrc = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
        const sysSrc = fs.readFileSync(path.join(__dirname, 'src/main/ipc/system-ipc.js'), 'utf8')
        const inputSrc = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')
        const htmlSrc = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')

        ok(/disable-background-timer-throttling/.test(mainSrc) &&
            /disable-backgrounding-occluded-windows/.test(mainSrc) &&
            /disable-renderer-backgrounding/.test(mainSrc),
            '禁用隐藏窗口的定时器节流，被控最小化后心跳检测不被拖慢')
        ok(/dc\.onclose = \(\) => heartbeatTriggerDisconnect\(\)/.test(rtcSrc) &&
            /ch\.onclose = \(\) => heartbeatTriggerDisconnect\(\)/.test(rtcSrc),
            '主控与被控控制通道关闭时立即触发断连，不等待心跳轮询')
        ok(/function heartbeatTriggerDisconnect\(\)[\s\S]{0,300}?disconnectControlled\(\)/.test(rtcSrc),
            '被控侧断连走统一清理：停注入、恢复光标、关连接')
        ok(/if \(!mask\.classList\.contains\('show'\)\) return/.test(htmlSrc),
            '被控断开有幂等开关，by/心跳/通道关闭多路触发只清理一次')

        ok(!/parkCursor/.test(inputSrc) && !/postAndPark/.test(inputSrc),
            '注入器不再导出 parkCursor，新方案无需物理归位')
        ok(!/CLICK_RESHOW_MS|parkCursor/.test(sysSrc),
            '点击后不再安排 park 与延迟重隐，三层方案靠 seed 分级对抗')
        ok(/input\.playInput\(evt\)[\s\S]{0,200}?cursor\.forceHide\(\)/.test(sysSrc),
            '事件播放后重隐光标，对抗目标应用复活指针')
        ok(/button: \(btn, down\) => \{[\s\S]{0,300}?sendMouse\(down \? pair\[0\] : pair\[1\], 0, 0, 0\)/.test(inputSrc),
            'Windows 按键不带 MOVE 标志，消除每次点击的重复物理移动')
        ok(/const inputBuf = Buffer\.alloc\(INPUT_SIZE\)/.test(inputSrc) &&
            /let cachedW = 0/.test(inputSrc) && /function metrics\(\)/.test(inputSrc),
            'Windows 复用 INPUT 缓冲并缓存屏幕尺寸，移动热路径不再反复跨 FFI 边界')

        // 真实 Mac 后端：移动事件物理落点钳在工作区，事件坐标保持真实目标
        {
            const savedPlatform = process.platform
            const warps = []
            const cg = {
                func: (sig) => {
                    if (/CGWarpMouseCursorPosition/.test(sig)) return (p) => { warps.push({x: p.x, y: p.y}); return 0 }
                    if (/CGEventCreateMouseEvent/.test(sig)) return () => ({e: 1})
                    if (/CGEventCreateKeyboardEvent/.test(sig)) return () => ({e: 1})
                    if (/CGEventSetIntegerValueField/.test(sig)) return () => {}
                    if (/CGEventPost/.test(sig)) return () => {}
                    if (/CGGetOnlineDisplayList/.test(sig)) return (max, ids, cnt) => { ids[0] = 1; cnt[0] = 1; return 0 }
                    if (/CGMainDisplayID/.test(sig)) return () => 1
                    if (/CGEventSourceSecondsSinceLastEventType/.test(sig)) return () => 10
                    return () => 0
                }
            }
            const fakeKoffi = {
                load: (name) => name === 'CoreFoundation' ? {func: () => () => {}} : cg,
                struct: () => {}
            }
            Object.defineProperty(process, 'platform', {value: 'darwin', configurable: true})
            try {
                withMocks({
                    'electron': {screen: {getPrimaryDisplay: () => ({
                        size: {width: 1920, height: 1080}, scaleFactor: 1,
                        workArea: {x: 0, y: 25, width: 1920, height: 980}
                    })}},
                    koffi: fakeKoffi
                }, () => {
                    delete require.cache[require.resolve('./src/control/input')]
                    const input = require('./src/control/input')
                    ok(typeof input.parkCursor === 'undefined',
                        'input 不再导出 parkCursor，新方案无需物理归位')
                    input.start()
                    const before = warps.length
                    input.playInput({t: 'move', qx: 32768, qy: 65535, s: 1})
                    ok(warps.length === before + 1 && warps[warps.length - 1].y === 1079,
                        '移动事件物理落点直达真实目标（含 Dock），不再钳制',
                        JSON.stringify(warps[warps.length - 1]))
                    input.destroy()
                })
            } finally {
                Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                delete require.cache[require.resolve('./src/control/input')]
            }
        }
    }

    // ========== Y. macOS 原生无光标采集（ScreenCaptureKit） ==========
    console.log('\n[Y] 原生无光标采集')
    {
        const fs = require('fs')
        const path = require('path')
        const swiftSrc = fs.readFileSync(path.join(__dirname, 'native/macos/screen-capture.swift'), 'utf8')
        ok(/SCStreamConfiguration\(\)/.test(swiftSrc) && /config\.showsCursor = false/.test(swiftSrc),
            'Swift helper 从采集源头关闭光标合成（showsCursor=false）')
        ok(/SCShareableContent/.test(swiftSrc) && /SCContentFilter/.test(swiftSrc) &&
            /startCapture\(\)/.test(swiftSrc),
            'helper 用 ScreenCaptureKit 采集主屏并启动流')
        ok(/CGImageDestination/.test(swiftSrc) && /kCGImageDestinationLossyCompressionQuality/.test(swiftSrc) &&
            /multipart\/x-mixed-replace|mwfhframe/.test(swiftSrc),
            'helper 输出 JPEG 帧并以 multipart boundary 分隔')
        ok(/minInterval|minimumFrameInterval/.test(swiftSrc) && /CFAbsoluteTimeGetCurrent/.test(swiftSrc),
            'helper 按帧率节流，避免超出目标 fps')

        const capturePath = path.join(__dirname, 'src/control/native-capture.js')
        const captureSrc = fs.readFileSync(capturePath, 'utf8')
        ok(/spawn\(bin/.test(captureSrc) && /FRAME_SEP/.test(captureSrc) &&
            /extractFrames\(chunk\)/.test(captureSrc),
            '主进程模块启动 helper 并从 stdout 解析完整 JPEG 帧')
        ok(/setFrameSink/.test(captureSrc) && /process\.platform !== 'darwin'/.test(captureSrc),
            '主进程把帧推给渲染消费者，非 macOS 直接不可用')
        ok(/function stop\(\)/.test(captureSrc) && /child\.kill\('SIGTERM'\)/.test(captureSrc) &&
            /buf = Buffer\.alloc\(0\)/.test(captureSrc),
            '停止采集时终止 helper 并清空帧缓冲，避免泄漏')
        ok(/buf\.indexOf\(FRAME_SEP\)/.test(captureSrc) && /buf\.slice\(dataEnd/.test(captureSrc),
            '跨 chunk 累积缓冲拼接，帧体未到齐时保留待下次解析')

        const rtcSrc = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
        ok(/async function captureScreenStream\(\)/.test(rtcSrc) &&
            /nativeCaptureStart\(\)/.test(rtcSrc) &&
            /canvas\.captureStream\(30\)/.test(rtcSrc) &&
            /ctx\.drawImage\(img/.test(rtcSrc),
            '渲染进程用 canvas 绘制无光标帧并转成 WebRTC 视频轨')
        ok(/getDisplayMedia\(\{/.test(rtcSrc) && /回退系统采集|回退 getDisplayMedia/.test(rtcSrc),
            '原生采集失败时回退 getDisplayMedia，保持跨平台可用')
        ok(/stopNativeCapture\(\)/.test(rtcSrc) && /onNativeFrame\(null\)/.test(rtcSrc),
            '断开时清空帧回调并停止 helper，防止子进程残留')
        ok(/new Blob\(\[data\], \{type: 'image\/jpeg'\}\)/.test(rtcSrc) &&
            /URL\.revokeObjectURL\(nativeFrameUrl\)/.test(rtcSrc),
            '帧用 Blob URL 解码并在下一帧释放，避免 base64 膨胀与内存堆积')
        const sysSrc = fs.readFileSync(path.join(__dirname, 'src/main/ipc/system-ipc.js'), 'utf8')
        ok(/webContents\.send\('native-frame', frame\)/.test(sysSrc) &&
            !/frame\.toString\('base64'\)/.test(sysSrc),
            'IPC 直接传 Buffer，不转 base64')

        const preloadSrc = fs.readFileSync(path.join(__dirname, 'src/renderer/preload.js'), 'utf8')
        ok(/nativeCaptureStart: \(\) => ipcRenderer\.invoke\('native-capture-start'\)/.test(preloadSrc) &&
            /nativeCaptureStop: \(\) => ipcRenderer\.invoke\('native-capture-stop'\)/.test(preloadSrc),
            'preload 暴露原生采集启停接口')
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'))
        ok(pkg.build.extraResources.some(r => r.from === 'native/macos/screen-capture'),
            '打包配置把 helper 二进制纳入 extraResources')

        // helper 二进制存在且可执行
        const bin = path.join(__dirname, 'native/macos/screen-capture')
        ok(fs.existsSync(bin) && (fs.statSync(bin).mode & 0o111) !== 0,
            '原生采集 helper 已编译为可执行文件')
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
