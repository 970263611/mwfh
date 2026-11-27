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
    }

    // F2. 动态显隐真实逻辑：mock koffi 模拟 win32，验证本地活动显示/静止隐藏
    {
        const savedPlatform = process.platform
        let tick = 100000
        let lastInput = 100000
        const fakeUser32 = {
            func: (sig) => {
                if (/GetLastInputInfo/.test(sig)) return (info) => { info.dwTime = lastInput; return true }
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
                        info.dwTime = state.lastInput >>> 0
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
    }

    // ========== F7. IPC 注入前记录空闲基准 ==========
    console.log('\n[F7] IPC 注入前基准记录')
    {
        const sysCode = fs.readFileSync(path.join(__dirname, 'ipc/system-ipc.js'), 'utf8')
        const seg = sysCode.slice(sysCode.indexOf("ipcMain.on('monitorInput'"))
        ok(/cursor\.noteInjectedInput\(\)[\s\S]{0,80}input\.playInput/.test(seg),
            '每次注入前先记录空闲基准，再播放输入事件')
    }

    // ========== F4. 系统光标方案重载失败可见 ==========
    console.log('\n[F4] 恢复失败可见性（win32 mock）')
    {
        const k = winKoffiForF4()
        function winKoffiForF4() {
            const state = {spiOk: false}
            const user32 = {
                func: (sig) => {
                    if (/SystemParametersInfoW/.test(sig)) return () => state.spiOk ? 1 : 0
                    if (/SetSystemCursor/.test(sig)) return () => true
                    return () => 1
                }
            }
            return {
                state,
                koffi: {load: () => user32, struct: () => {}}
            }
        }
        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
        let mc = null
        let hiddenOk = false
        try {
            withMocks({koffi: k.koffi}, () => {
                delete require.cache[require.resolve('./cursor')]
                mc = require('./cursor')
                // ensureBackend 在 hide() 内首次 require koffi，必须在 mock 作用域内触发
                hiddenOk = mc.hide()
            })
            ok(hiddenOk === true, '隐藏成功（光标方案重载失败不影响隐藏）')
            ok(mc.show() === false, '方案重载失败时 show() 如实返回 false')
            ok(/方案重载失败/.test(mc.getError() || ''), '重载失败原因写入 getError 供追踪面板查看')
            ok(mc.isHidden() === false, '恢复失败也清空隐藏状态，避免后续 hide 被幂等挡住')
        } finally {
            if (mc && mc.isAutoHiding()) mc.stopAutoHide()
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
            delete require.cache[require.resolve('./cursor')]
            require('./cursor')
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
            fireWin(type) { if (winHandlers[type]) winHandlers[type]() },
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
        }

        // 配置
        {
            const r = makeRtc()
            const cfg = r.sandbox.rtcConfig()
            ok(cfg.iceServers[0].urls.includes('stun:'), 'RTC 配置含 STUN 服务器')
            ok(cfg.iceCandidatePoolSize === 2 && cfg.bundlePolicy === 'max-bundle', '候选池与 bundle 策略正确')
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
    }

    // ========== K. 华为 IPC 装配与节点管理 ==========
    console.log('\n[K] IPC 装配与节点管理（ipc/）')
    {
        const handlers = {}
        const invokeHandlers = {}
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
            ok(/peerClose\(pc_\)\.finally\(\(\) => window\.ea\.restore\(\)\)/.test(rtcCloseCode),
                '被控关闭用 finally 确保恢复窗口与光标')
            ok(['get-nodes', 'get-traces', 'get-node-name', 'get-my-secret', 'get-public-ipv6'].every(k => invokeHandlers[k]), '关键双向 IPC 全部注册')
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
            return {
                handlers,
                on: (k, fn) => { handlers[k] = fn },
                emit: (k, ...args) => { if (handlers[k]) handlers[k](...args) },
                once: (k, fn) => { handlers[k] = fn },
                removeListener: (k) => { delete handlers[k] },
                setTimeout: () => {},
                destroy: () => {},
                write: () => true,
                end: () => {}
            }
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
            request: (opts, cb) => { const req = fakeEmitter(); requests.push({type: 'REQUEST', opts}); const res = makeResponse(200, '{"code":200}'); cb(res); process.nextTick(() => res.emitData()); return req }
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
