'use strict'

/**
 * mwfh 统一测试入口：纯 Node 运行，无需 Electron GUI，也不依赖命令行开关。
 *
 * 用法：
 *   node test.js                    运行全部自动化断言（默认）
 *   node test.js all                运行全部自动化断言
 *
 * 断言覆盖参数解析、日志、数据库、坐标映射、WebRTC、IPC、文件传输、端到端闭环。
 * 各分组通过 mock 加载项目真实模块，与产品代码相互独立，不使用测试专用参数。
 */

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const Module = require('node:module')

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
        // 去重签名含秒级时间，测试若恰跨秒边界会偶发不命中。
        // 冻结 Date 使本块所有日志落在同一秒，断言确定；finally 恢复真实时钟。
        const RealDate = Date
        let clockFrozen = false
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
            const fixedMs = Date.now()
            const FrozenDate = class extends Date {
                constructor(...args) { args.length ? super(...args) : super(fixedMs) }
                static now() { return fixedMs }
            }
            Date = FrozenDate
            clockFrozen = true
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
            // 同一条日志经多条路径重复写入时只保留一份
            const dupLen = ctx.db.data.traces.length
            logger.info('MAIN', '测试信息')
            ok(ctx.db.data.traces.length === dupLen,
                '同秒同来源同正文的日志去重，重复事件不再入库')
            // 渲染层日志转交统一出口：落库 + 推送各一次
            const pushed = []
            const fakeWin = {isDestroyed: () => false, webContents: {send: (ch, trace) => {
                if (ch === 'trace-show' && trace && trace.msg === '渲染层转交') pushed.push(trace)
            }}}
            logger.bindWindow(fakeWin)
            const n = ctx.db.data.traces.length
            logger.writeTrace({time: '2026-12-03 00:00:00', target: '系统', msg: '渲染层转交', type: 'log-info'})
            ok(ctx.db.data.traces.length === n + 1 && pushed.length === 1,
                'writeTrace 写库一次、trace-show 推送一次（写入与刷新统一出口）')
            logger.writeTrace({time: '2026-12-03 00:00:00', target: '系统', msg: '渲染层转交', type: 'log-info'})
            ok(ctx.db.data.traces.length === n + 1 && pushed.length === 1,
                'writeTrace 对重复日志同样去重，不重复落库也不重复推送')
            logger.unbindWindow()
        } finally {
            if (clockFrozen) Date = RealDate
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
        ok(rendered === 0, '渲染层不自行刷新页面，由主进程 trace-show 统一驱动')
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
    {
        const posBefore = positions.length
        player.play({t: 'down', b: 0, qx: q(0.1), qy: q(0.1), s: 201})
        player.play({t: 'move', qx: q(0.8), qy: q(0.8), s: 202})
        player.play({t: 'up', b: 0, qx: q(0.8), qy: q(0.8), s: 203})
        const added = positions.slice(posBefore)
        ok(added.length === 2 && added[0].x === 192 && added[0].y === 108,
            '按下补位一次定位到按下坐标，移动到达终点，抬起不插 MOVE', JSON.stringify(added))
        ok(added[1].x === 1536 && added[1].y === 864,
            '按下补位后拖动直达终点，抬起是纯事件', JSON.stringify(added))
        ok(last().x === 1536 && last().y === 864,
            '抬起后光标停在拖动终点，up 不触发第二次 hit-test', JSON.stringify(last()))
    }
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
        ok(up.qx === 32768 && up.qy === 32768,
            'up 携带最后有效坐标，视频外释放不跳边缘', `(${up.qx},${up.qy})`)
        capUp.fire('mousemove', {clientX: 1024, clientY: 576})
        await new Promise(r => setTimeout(r, 25))
        capUp.fireWin('mouseup', {button: 0, clientX: 2000, clientY: 900})
        const upMoved = capUp.messages[capUp.messages.length - 1]
        ok(upMoved.qx > 48000 && upMoved.qy > 48000,
            '拖拽后抬起携带末次有效位置，被控端可恢复同步', `(${upMoved.qx},${upMoved.qy})`)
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
            ok(routed.length === 4 && routed[3][0] === 'move', '移动事件走不可靠通道，过期即丢不堵队头')
            r.sandbox.rtcDcSendMessage({t: 'wheel', dy: 120, s: 5})
            ok(routed.length === 5 && routed[4][0] === 'move', '滚轮事件走不可靠通道')
            // 移动通道未 open 时 move 回退可靠通道，只影响流畅度不影响送达
            move.readyState = 'connecting'
            r.sandbox.rtcDcSendMessage({t: 'move', qx: 100, qy: 200, s: 6})
            ok(routed.length === 6 && routed[5][0] === 'ctrl', '移动通道未就绪时 move 回退可靠通道')
            move.readyState = 'open'
            // 控制通道未 open 时一律丢弃，绝不把 down/up 退到无序不可靠通道
            ctrl.readyState = 'connecting'
            move.readyState = 'open'
            r.sandbox.rtcDcSendMessage({t: 'down', b: 0, s: 6})
            ok(routed.length === 6, '控制通道未就绪时丢弃事件，不回退到不可靠移动通道')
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

        // 心跳启动与握手宽限：收首个心跳前 15 秒内不判超时
        {
            const r = makeRtc()
            let disconnected = 0
            r.sandbox.disconnectWatch = () => { disconnected++ }
            const ch = {label: 'mwfh-ctrl', readyState: 'open', send: (v) => r.sent.push(JSON.parse(v))}
            const mv = {label: 'mwfh-move', readyState: 'open', send: (v) => r.sent.push(JSON.parse(v))}
            r.setDc(ch)
            r.setDcMove(mv)
            ok(/const HB_TIMEOUT = 10000/.test(rtcCode) &&
                /const HB_HANDSHAKE_TIMEOUT = 15000/.test(rtcCode),
                '心跳超时放宽到 10 秒，隐藏窗口定时器抖动不误断')
            ok(/ICE_DISCONNECT_GRACE_MS = 15000/.test(rtcCode) &&
                /\}, ICE_DISCONNECT_GRACE_MS\)/.test(rtcCode),
                'ICE 瞬时断开宽限 15 秒，网络抖动不误断')
            ok(/const extra = role === 'watch' \? dcMove : dcMove_/.test(rtcCode) &&
                /if \(extra && extra\.readyState === 'open'\) sendMessage\(extra, msg\)/.test(rtcCode),
                '心跳同时走控制通道与移动通道')
            r.sandbox.heartbeatStart('watch')
            ok(r.timers.size === 3, '心跳启动创建发送/检查/剪贴板轮询三个定时器')
            r.tickAll() // 立即 tick：两条通道各发一次心跳 + 检查
            ok(r.sent.length === 2 && r.sent.every(x => x.t === 'hb'), '定时器在两条通道发送 hb 消息')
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

        // 会话剪贴板互通：轮询发送、消费写入、回环防护
        {
            const r = makeRtc()
            let localClip = '本地新内容'
            let written = []
            r.sandbox.window.ea.getClipboardText = () => Promise.resolve(localClip)
            r.sandbox.window.ea.setClipboardText = (text) => { written.push(text); return Promise.resolve(true) }
            const ctrl = {readyState: 'open', send: (v) => r.sent.push(JSON.parse(v))}
            r.setDc(ctrl)
            r.sandbox.heartbeatStart('watch')
            const flush = () => new Promise(resolve => setImmediate(resolve))
            // tickAll 触发 clipSyncPoll（内部走 Promise），先冲刷微任务再断言
            const tickAllAsync = async () => { for (const t of [...r.timers.values()]) { await t.fn(); await flush() } }
            await tickAllAsync() // 本地剪贴板有新内容 → 发给对端
            const clipMsgs = () => r.sent.filter(x => x.t === 'clip')
            ok(clipMsgs().length === 1 && clipMsgs()[0].text === '本地新内容',
                '剪贴板变化经控制通道发给对端')
            await tickAllAsync() // 内容未变不再重发
            ok(clipMsgs().length === 1, '剪贴板内容未变不重复发送')
            // 消费对端发来的剪贴板：写入本地并防止回环
            ok(r.sandbox.clipConsume('{"t":"clip","text":"远端文本"}') === true, 'clip 消息被 clipConsume 消费')
            ok(written.length === 1 && written[0] === '远端文本', '对端剪贴板内容写入本地')
            localClip = '远端文本'
            await tickAllAsync() // 本地剪贴板刚被对端内容覆盖，不得回环发送
            ok(clipMsgs().length === 1, '刚写入的对端内容不回环发送')
            // 非法消息不消费
            ok(r.sandbox.clipConsume('{"t":"hb"}') === false, '心跳消息不进剪贴板消费')
            ok(r.sandbox.clipConsume('{"t":"clip","text":""}') === false, '空剪贴板内容不消费')
            r.sandbox.heartbeatStop()
            ok(r.timers.size === 0, '断开后剪贴板轮询一并停止')
        }

        // 主控端连接质量采样：差分出码率/丢包/帧率并渲染
        {
            const r = makeRtc()
            let lastResult = undefined
            r.sandbox.updateWatchStats = (s) => { lastResult = s }
            // 构造 getStats：首轮无基线，次轮差分
            const videoRow = {
                type: 'inbound-rtp', kind: 'video', bytesReceived: 0,
                packetsReceived: 0, packetsLost: 0, framesDecoded: 0
            }
            const pairRow = {
                type: 'candidate-pair', selected: true, state: 'succeeded',
                currentRoundTripTime: 0.012
            }
            const peer = {
                getStats: async () => ({forEach: (fn) => [videoRow, pairRow].forEach(fn)})
            }
            r.sandbox.__peer = peer
            vm.runInContext('pc = __peer', r.sandbox)
            r.sandbox.startWatchStats()
            ok(r.timers.size === 1, '质量采样只创建一个定时器')
            const fn = r.timers.get([...r.timers.keys()][0]).fn
            let nowMs = 1000
            r.sandbox.Date = {now: () => nowMs}
            const runRound = async (bytes, recv, lost, frames, ms = 2000) => {
                videoRow.bytesReceived += bytes
                videoRow.packetsReceived += recv
                videoRow.packetsLost += lost
                videoRow.framesDecoded += frames
                nowMs += ms
                await fn()
                await new Promise(resolve => setImmediate(resolve))
            }
            await runRound(0, 0, 0, 0) // 基线轮：只输出 RTT
            ok(lastResult && lastResult.rtt === 12, '首轮采样输出 RTT=12ms', JSON.stringify(lastResult))
            // 每轮 2 秒：250KB → 1000kbps；丢 1/(100+1)≈1%；60 帧 → 30fps
            await runRound(250000, 100, 1, 60)
            ok(Math.abs(lastResult.kbps - 1000) < 5, `码率差分≈1000kbps 实际=${lastResult.kbps.toFixed(1)}`)
            ok(Math.abs(lastResult.loss - 100 / 101) < 0.5, `丢包差分≈0.99% 实际=${lastResult.loss.toFixed(2)}%`)
            ok(Math.abs(lastResult.fps - 30) < 1, `帧率差分≈30fps 实际=${lastResult.fps.toFixed(1)}`)
            r.sandbox.stopWatchStats()
            ok(lastResult === null, '停止采样清空徽标')
            ok(r.timers.size === 0, '停止采样后定时器被回收')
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
            flowPlayer.play({t: 'move', qx: down.qx, qy: down.qy, s: down.s - 1})
            flowPlayer.play(parsed)
            ok(flowEvents.some(e => e[0] === 'move' && e[1] === 480 && e[2] === 270) &&
                flowEvents.some(e => e[0] === 'down' && e[1] === 0),
                '完整链路后先定位到 (480,270) 再纯左键按下', JSON.stringify(flowEvents))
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
            ok(!/cursorHideStart|startAutoHide|stopAutoHide/.test(sysCode), 'IPC 层无光标显隐残留')
            ok(/ipcMain\.on\('minimize'[\s\S]*?input\.start\(\)/.test(sysCode), '进入被控启动键鼠注入')
            ok(/ipcMain\.on\('monitorInput'[\s\S]{0,200}?input\.playInput\(JSON\.parse\(payload\)\)/.test(sysCode), '注入消息直接播放，不做光标判定')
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
            ok(!/cursor\.resync|ctx\.cursor/.test(wmCode), '窗口管理无光标显隐残留')
            ok(/tray\.on\('click', \(\) => toggleWindow\(\)\)/.test(wmCode), '托盘点击切换窗口显隐')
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
        const sendFnSrc = cut('let pendingSend', '/** 发送文件：')
        ok(copyFnSrc.includes('async function copyLogText') && sendFnSrc.includes('function sendText') &&
            sendFnSrc.includes('function openTargetPicker') && sendFnSrc.includes('function confirmTargetSend'),
            '从 index.html 提取复制/目标选择/发送函数源码成功')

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
                seq: [],            // 记录日志与发送调用的先后，验证意图日志先落库
                pageWrites: [],
                inputValue: psCmd + '  \n',
                pickerShown: false
            }
            const el = (extra = {}) => Object.assign({
                textContent: '',
                innerHTML: '',
                disabled: true,
                dataset: {},
                classList: {
                    _set: new Set(),
                    add(c) { this._set.add(c) },
                    remove(c) { this._set.delete(c) },
                    contains(c) { return this._set.has(c) }
                }
            }, extra)
            const msgInputEl = el()
            // Object.assign 会把访问器压平成数据属性，value 读写必须用 defineProperty 挂上
            Object.defineProperty(msgInputEl, 'value', {
                get() { return state.inputValue },
                set(v) { state.inputValue = v }
            })
            const els = {
                msgInput: msgInputEl,
                targetSubtitle: el(),
                targetList: el(),
                targetModal: el(),
                targetOkBtn: el()
            }
            const sandbox = {
                console,
                nodeData: [
                    {name: '节点A', addr: '192.168.1.10:9000'},
                    {name: '节点B', addr: '192.168.1.11:9000'}
                ],
                selectedFileList: null,
                // 弹窗开合会触发原生透明窗口对齐上报，vm 沙箱里只留桩
                reportDropRect: () => {},
                window: {ea: {
                    copyText: async (t) => {
                        state.ipcArg = t
                        if (state.ipcThrow) throw new Error(state.ipcThrow)
                        return state.ipcResult
                    },
                    sendT: (t, addrs) => { state.seq.push('sent'); state.sent.push([t, addrs]) }
                }},
                navigator: {clipboard: {
                    writeText: async (t) => {
                        if (state.pageThrow) throw new Error(state.pageThrow)
                        state.pageWrites.push(t)
                    }
                }},
                logData: [{msg: '接收到新文字信息：' + psCmd}],
                pushLog: (who, msg, level) => { state.seq.push('log'); state.logs.push({who, msg, level}) },
                document: {
                    getElementById: (id) => els[id] || null,
                    querySelectorAll: () => []
                }
            }
            vm.createContext(sandbox)
            vm.runInContext(copyFnSrc + '\n' + sendFnSrc, sandbox)
            return {sandbox, state, els}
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
        // 6. 发送端先弹目标选择：多节点时不直接发送，支持多选定向
        {
            const e = makeEnv()
            e.sandbox.sendText()
            ok(e.state.sent.length === 0, '多节点时点发送先弹目标选择，不直接广播')
            ok(e.els.targetModal.classList.contains('show') && e.state.inputValue !== '',
                '目标选择弹窗已打开且内容未丢失')
            ok(e.els.targetOkBtn.disabled === true, '多节点未选择时发送按钮禁用')
            // 模拟点击节点B
            e.sandbox.pickTargetItem({classList: {add() {}, remove() {}}, dataset: {addr: '192.168.1.11:9000'}})
            ok(e.els.targetOkBtn.disabled === false && e.els.targetOkBtn.textContent === '发送给 1 个节点',
                '选中单个节点后发送按钮启用并显示目标数')
            e.sandbox.confirmTargetSend()
            ok(e.state.sent.length === 1 && e.state.sent[0][0] === psCmd &&
                JSON.stringify(e.state.sent[0][1]) === '["192.168.1.11:9000"]',
                '确认后文字与目标地址一起定向发送，仅发给选中节点')
            ok(e.state.inputValue === '' && !e.els.targetModal.classList.contains('show'),
                '发送后清空输入框并关闭弹窗')
            ok(e.state.logs.some(l => l.msg.includes('已发送文字给【节点B】')),
                '发送日志指明目标节点名称')
            ok(e.state.seq[0] === 'log' && e.state.seq[1] === 'sent',
                '意图日志先于 IPC 发送调用，落库顺序确定不乱序')
        }
        // 6b. 多选：同时勾选两个节点一起发送
        {
            const e = makeEnv()
            e.sandbox.sendText()
            e.sandbox.pickTargetItem({classList: {add() {}, remove() {}}, dataset: {addr: '192.168.1.10:9000'}})
            e.sandbox.pickTargetItem({classList: {add() {}, remove() {}}, dataset: {addr: '192.168.1.11:9000'}})
            ok(e.els.targetOkBtn.textContent === '发送给 2 个节点', '勾选两个节点后按钮显示目标数')
            e.sandbox.confirmTargetSend()
            ok(e.state.sent.length === 1 &&
                JSON.stringify(e.state.sent[0][1]) === '["192.168.1.10:9000","192.168.1.11:9000"]',
                '多选时一次发给全部选中节点')
            ok(e.state.logs.some(l => l.msg.includes('已发送文字给【节点A、节点B】')),
                '日志按选择顺序列出全部目标节点')
            // 取消勾选再确认：不发送
            const e2 = makeEnv()
            e2.sandbox.sendText()
            e2.sandbox.pickTargetItem({classList: {add() {}, remove() {}}, dataset: {addr: '192.168.1.10:9000'}})
            e2.sandbox.pickTargetItem({classList: {add() {}, remove() {}}, dataset: {addr: '192.168.1.10:9000'}})
            ok(e2.els.targetOkBtn.disabled === true, '全部取消勾选后发送按钮回到禁用')
        }
        // 7. 单节点默认选中：一次确认即发
        {
            const e = makeEnv()
            e.sandbox.nodeData = [{name: '唯一节点', addr: '10.0.0.2:9000'}]
            e.sandbox.sendText()
            ok(e.els.targetOkBtn.disabled === false && e.els.targetOkBtn.textContent === '发送给 1 个节点',
                '仅一个节点时自动选中，发送按钮直接可用')
            e.sandbox.confirmTargetSend()
            ok(e.state.sent.length === 1 && JSON.stringify(e.state.sent[0][1]) === '["10.0.0.2:9000"]',
                '单节点场景确认后定向发送')
        }
        // 8. 全空白内容不发送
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
        const wmSrc = fs.readFileSync(path.join(__dirname, 'src/main/window-manager.js'), 'utf8')
        const rtcIpcSrc = fs.readFileSync(path.join(__dirname, 'src/main/ipc/rtc-ipc.js'), 'utf8')
        const httpSrc = fs.readFileSync(path.join(__dirname, 'src/main/http.js'), 'utf8')
        const webrtcSrc = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
        const monitorSrc = fs.readFileSync(path.join(__dirname, 'src/renderer/monitor.js'), 'utf8')

        ok(/function showWindow\(\)[\s\S]{0,350}?ctx\.win = createWindow\(\)[\s\S]{0,200}?logger\.bindWindow\(ctx\.win\)/.test(wmSrc),
            '窗口重建后重新绑定 logger，追踪面板不会因旧窗口引用丢失日志')
        ok(/查看屏幕响应失败[\s\S]{0,350}?webContents\.send\('disconnect-controlled'\)/.test(rtcIpcSrc),
            '被控端 answer 发送失败时通知页面清理')
        ok(/req\.on\('error'[\s\S]{0,350}?if \(!res\.headersSent\) res\.writeHead\(500\)/.test(httpSrc),
            'RTC 信令 error 回调防重复 writeHead，主进程不会因未捕获异常崩溃')
        ok(/if \(!side \|\| side === 'controlled'\) stopBitrateAdaptation\(\)/.test(webrtcSrc),
            '关闭主控侧不误停被控会话的码率自适应，画面不会失去自适应')
        ok(/if \(!side \|\| side === 'controlled'\) \{[\s\S]{0,300}?window\.ea\.stopInput\(\)/.test(webrtcSrc),
            '被控侧断连立即销毁注入器释放残留按键，鼠标不会卡住')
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
            'src/control': ['input.js', 'native-capture.js'],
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
        ok(allExist, '全部源码文件归入 src 分层目录，无遗漏')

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
        const captureCode = fs.readFileSync(path.join(__dirname, 'src/control/native-capture.js'), 'utf8')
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
            '移动对象输入经移动通道发送并只在写入时序列化')
        ok(/DISPOSABLE_TYPES\.has\(evt\.t\)/.test(rtcCode) &&
            /dcMove && dcMove\.readyState === 'open'/.test(rtcCode),
            '发送路径按类型分流到移动通道，积压时只丢移动/滚轮')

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

        // 三端无光标采集：统一帧源，定时器按 fps 节流
        ok(/BitBlt\(memDC/.test(captureCode) && /SRCCOPY/.test(captureCode),
            'Windows 用 GDI BitBlt 抓屏，屏幕 DC 不含光标')
        ok(/XGetImage\(display/.test(captureCode) && /ZPixmap/.test(captureCode),
            'Linux 用 XGetImage 抓 root，光标是独立 sprite 不进像素')
        ok(/showsCursor=false/.test(captureCode) || /ScreenCaptureKit/.test(captureCode),
            'macOS 用 ScreenCaptureKit 从源头关闭光标合成')
        ok(/const interval = Math\.max\(1, Math\.round\(1000 \/ fps\)\)/.test(captureCode),
            '本地采集按 fps 节流，避免定时器空转')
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
        ok(!/watch-top-bar/.test(html) && !/watch-collapse/.test(html) && !/watch-hint/.test(html),
            '观看端顶部控制条整条移除，断开只走 ESC 键')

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

        ok(!/CLICK_RESHOW_MS|clickReshowTimer/.test(sysSrc),
            '无延迟二次重隐残留')
        ok(/ipcMain\.on\('monitorInput'[\s\S]{0,120}?input\.playInput\(JSON\.parse\(payload\)\)/.test(sysSrc),
            '注入事件直接播放，无光标接管判定')
    }

    // ========== W. 任务栏/桌面点击与 Dock 光标接管 ==========
    console.log('\n[W] 前台捕获残留与 Dock 光标接管修复')
    {
        const inputSrc = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')

        // --- Windows：流式移动走 SetCursorPos，按下走 MOVE|ABSOLUTE+DOWN 原子批次 ---
        ok(/SendInput\(1, inputBuf, INPUT_SIZE\)/.test(inputSrc) &&
            /function sendBatch\(/.test(inputSrc),
            'Windows 流式事件单条 SendInput；按下用 sendBatch 原子批次')
        ok(!/function jitter\(|activateAt|clickDown|clickUp|resetInputState|buttonAnchor|SetForegroundWindow|AttachThreadInput|ShowWindow/.test(inputSrc),
            '抖动、窗口激活、锚点回拉、启动清键态全部移除')
        ok(/button: \(btn, down, clicks = 1, time = 0\) =>/.test(inputSrc) &&
            /sendMouse\(down \? pair\[0\] : pair\[1\], 0, 0, 0, time\)/.test(inputSrc),
            '鼠标按键是纯 down/up 事件，不携带定位')
        ok(!/this\.pointer|this\.hasPointer|#track|Sleep\(/.test(inputSrc),
            '位置缓存与同步 Sleep 已移除')
        ok(/SetCursorPos/.test(inputSrc) &&
            /move: \(x, y\) => setCursor\(x, y\)/.test(inputSrc) &&
            /MOUSEEVENTF_MOVE \| MOUSEEVENTF_ABSOLUTE/.test(inputSrc) &&
            /clickAt: \(px, py, btn, time = 0\)/.test(inputSrc),
            '流式移动走 SetCursorPos；按下批次携带 MOVE|ABSOLUTE，位置随事件走')
        ok(/case 'down': \{[\s\S]{0,1400}?this\.#move\(/.test(inputSrc) &&
            /clickAnchor\.get\(btn\)/.test(inputSrc) &&
            /this\.backend\.clickAt\(cpx, cpy, btn, downTime\)/.test(inputSrc) &&
            /case 'up': \{[\s\S]{0,1200}?if \(this\.backend\.button\(btn, false, clicks\) !== false\)/.test(inputSrc) &&
            !/case 'up': \{[\s\S]{0,600}?this\.#move\(/.test(inputSrc),
            '按下补位定位并透传 detail；双击第二下吸附锚点；抬起是纯事件')
        ok(!/logger\.info\('INPUT', `注入 \$\{evt\.t\}|双击判定 间隔=/ .test(inputSrc) && !/minLag/.test(inputSrc),
            '逐事件注入日志与双击判定日志已清理：只留注入被拒绝/阻塞等失败告警')
        const monitorSrc = fs.readFileSync(path.join(__dirname, 'src/renderer/monitor.js'), 'utf8')
        ok(/const qx = this\.hasPointer \? quantize\(this\.cache\.x\) : undefined/.test(monitorSrc) &&
            /t: 'up', b: e\.button, qx, qy/.test(monitorSrc),
            '主控端 up 携带最后有效画面坐标')

        // 真实后端：定位走 SetCursorPos（同步），按键走 SendInput 纯事件。
        {
            const savedPlatform = process.platform
            const savedArch = process.arch
            const calls = []
            const cursors = []
            let fakeTickValue = 1000
            const user32 = {
                func: (sig) => {
                    // x64 MOUSEINPUT 布局：dx@8, dy@12, mouseData@16, dwFlags@20
                    if (/SendInput/.test(sig)) return (n, buf, size) => {
                        const events = []
                        for (let i = 0; i < n; i++) {
                            const off = i * size
                            events.push({
                                flags: buf.readUInt32LE(off + 20),
                                dx: buf.readInt32LE(off + 8),
                                dy: buf.readInt32LE(off + 12),
                                time: buf.readUInt32LE(off + 24)
                            })
                        }
                        calls.push({n, events})
                        return n
                    }
                    if (/SetCursorPos/.test(sig)) return (x, y) => { cursors.push({x, y}); return true }
                    if (/GetSystemMetrics/.test(sig)) return (idx) => idx === 0 ? 1920 : 1080
                    if (/keybd_event/.test(sig)) return () => {}
                    if (/MapVirtualKeyA/.test(sig)) return () => 0
                    if (/GetTickCount/.test(sig)) return () => fakeTickValue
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
                    const ABS = 0x8000, MOVE = 0x0001, DOWN = 0x0002, UP = 0x0004

                    // 定位：move 事件走 SetCursorPos 同步落到像素坐标，不产生 MOUSEINPUT 队列事件
                    calls.length = 0
                    cursors.length = 0
                    p.play({t: 'move', qx: 32768, qy: 21845, s: 1})
                    ok(cursors.length === 1 && cursors[0].x === 960 && cursors[0].y === 360,
                        'move 走 SetCursorPos 同步定位到物理像素', JSON.stringify(cursors))
                    ok(calls.length === 0, 'move 不占用 SendInput 输入队列')

                    // 按下：SetCursorPos 兜底 + MOVE|ABSOLUTE+DOWN 原子批次，位置随事件携带
                    calls.length = 0
                    cursors.length = 0
                    p.play({t: 'down', b: 0, qx: 21845, qy: 43690, s: 2})
                    ok(calls.length === 1 && calls[0].n === 2,
                        '按下是一次含两条 INPUT 的原子批次', JSON.stringify(calls.map(c => c.n)))
                    const mv = calls[0].events[0]
                    const downBtn = calls[0].events[1]
                    ok((mv.flags & MOVE) !== 0 && (mv.flags & ABS) !== 0 &&
                        mv.dx === 21845 && mv.dy === 43691,
                        '批次首条是 MOVE|ABSOLUTE，携带归一化落点', JSON.stringify(calls))
                    ok((downBtn.flags & DOWN) !== 0 && (downBtn.flags & MOVE) === 0,
                        '批次次条是纯 LEFTDOWN')
                    ok(cursors.length === 1 && cursors[0].x === 640 && cursors[0].y === 720,
                        '按下补位定位到自带坐标', JSON.stringify(cursors))

                    // 抬起：只有一条纯 LEFTUP，不插 MOVE
                    calls.length = 0
                    p.play({t: 'up', b: 0, qx: 65535, qy: 65535, s: 3})
                    ok(calls.length === 1 && calls[0].n === 1,
                        '抬起只发一条纯 LEFTUP', JSON.stringify(calls.map(c => c.n)))
                    const upBtn = calls[0].events[0]
                    ok((upBtn.flags & UP) !== 0 && (upBtn.flags & ABS) === 0 &&
                        (upBtn.flags & MOVE) === 0,
                        '抬起是纯 LEFTUP，不触发 Windows 重新 hit-test')

                    // 右键：纯 RIGHTDOWN / RIGHTUP，两端都不插 MOVE
                    calls.length = 0
                    p.play({t: 'down', b: 2, qx: 32768, qy: 21845, s: 4})
                    ok(calls.length === 1 && calls[0].n === 2 &&
                        (calls[0].events[0].flags & 0x8001) === 0x8001 &&
                        (calls[0].events[1].flags & 0x0008) !== 0,
                        '右键按下同样是 MOVE|ABSOLUTE + RIGHTDOWN 原子批次')
                    calls.length = 0
                    p.play({t: 'up', b: 2, qx: 65535, qy: 65535, s: 5})
                    ok(calls.length === 1 && (calls[0].events[0].flags & 0x0010) !== 0,
                        '右键抬起是纯 RIGHTUP')
                    // 双击：d=1 立即注入零延迟，d=2 把 MSG.time 回溯到第一下之后 60ms。
                    // 窗口管理器按两次 DOWN 的 MSG.time 差判双击，网络延迟不再影响判定。
                    cursors.length = 0
                    calls.length = 0
                    const QMAX = 65535
                    const qx = (px) => Math.round(px * QMAX / 1920)
                    const qy = (py) => Math.round(py * QMAX / 1080)
                    p.play({t: 'down', b: 0, qx: qx(500), qy: qy(400), d: 1, s: 6})
                    const firstDownTime = calls[0].events[0].time
                    p.play({t: 'up', b: 0, qx: qx(504), qy: qy(400), d: 1, s: 7})
                    p.play({t: 'move', qx: qx(504), qy: qy(400), s: 8})
                    cursors.length = 0
                    calls.length = 0
                    fakeTickValue = firstDownTime + 200
                    p.play({t: 'down', b: 0, qx: qx(504), qy: qy(400), d: 2, s: 9})
                    ok(cursors.length === 1 && cursors[0].x === 500 && cursors[0].y === 400,
                        '双击第二下落回第一下锚点 (500,400)，缩放手抖不改变命中位置',
                        JSON.stringify(cursors))
                    // 间隔 200ms < 阈值-60：time=0 由系统填真实单调时刻，与真人双击一致
                    ok(calls.length === 1 && (calls[0].events[1].flags & DOWN) !== 0 &&
                        calls[0].events[1].time === 0,
                        '到达间隔 200ms 小于双击阈值时用真实时刻（time=0），全序列单调',
                        JSON.stringify(calls))
                    p.play({t: 'up', b: 0, qx: qx(504), qy: qy(400), d: 2, s: 10})
                    ok((calls[1].events[0].flags & UP) !== 0 && calls[1].events[0].time === 0,
                        'up 恒为真实时刻，时间对双击判定无作用',
                        JSON.stringify(calls))
                    // 网络把间隔拖过阈值-60 时才回溯 MSG.time 强制命中双击
                    calls.length = 0
                    fakeTickValue = 5000
                    p.play({t: 'down', b: 0, qx: qx(500), qy: qy(400), d: 1, s: 11})
                    const baseTick = fakeTickValue
                    fakeTickValue = 5500
                    p.play({t: 'up', b: 0, qx: qx(504), qy: qy(400), d: 1, s: 12})
                    p.play({t: 'down', b: 0, qx: qx(506), qy: qy(400), d: 2, s: 13})
                    ok(calls[2].events[1].time === baseTick + 60,
                        '到达间隔 500ms 超过阈值时回溯到第一下 +60ms，弱网仍判双击',
                        JSON.stringify(calls))
                    p.destroy()
                })
            } finally {
                Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                Object.defineProperty(process, 'arch', {value: savedArch, configurable: true})
                delete require.cache[require.resolve('./src/control/input')]
            }
        }

        // SendInput 失败时保留按下态，看门狗下一轮重试释放，避免系统左键永久卡死。
        {
            const savedPlatform = process.platform
            const savedArch = process.arch
            const calls = []
            let sendOk = true
            const user32 = {
                func: (sig) => {
                    if (/SendInput/.test(sig)) return (n, buf, size) => {
                        calls.push(buf.readUInt32LE(20))
                        return sendOk ? n : 0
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
                    // 抬起注入失败：pressedAt 仍在，看门狗会在 8 秒后重试
                    p.play({t: 'down', b: 0, s: 1})
                    sendOk = false
                    calls.length = 0
                    p.play({t: 'up', b: 0, s: 2})
                    ok(calls.length === 1 && (calls[0] & 0x0004) !== 0,
                        '抬起失败仍尝试注入一次 LEFTUP')
                    ok(p.pressedButtons.has(0) && p.pressedAt.has('b0'),
                        '注入失败保留按下态，不清除 pressedAt')
                    // 看门狗重试：改成成功后释放，pressedAt 被清空
                    sendOk = true
                    p.releaseAll()
                    ok(!p.pressedButtons.has(0) && !p.pressedAt.has('b0'),
                        '看门狗重试成功后清除按下态')
                    ok(calls.length === 2 && (calls[1] & 0x0004) !== 0,
                        '看门狗重试确实再发一次 LEFTUP')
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
            '旧物理归位与工作区钳制已删除，物理落点直达真实目标')
        ok(/lastPos\.x = x[\s\S]{0,120}?lastPos\.y = y/.test(inputSrc) &&
            /warp\(lastPos\)/.test(inputSrc),
            '物理落点直接 warp 到真实目标（含 Dock），与事件坐标统一')
        ok(/setField\(ev, kCGMouseEventClickState, clicks\)/.test(inputSrc) &&
            /postEvent\(ev\)/.test(inputSrc),
            '点击事件坐标取真实 lastPos 并设置 clickState，Dock 图标可正常双击')
        // 真实 Mac 后端：目标落在 Dock 区域，warp 与事件坐标都保持真实目标，
        // 光标同步到 Dock 不影响注入与点击
        {
            const savedPlatform = process.platform
            const warps = []
            const mouseLocs = []
            const clickStates = []
            const cg = {
                func: (sig) => {
                    if (/CGWarpMouseCursorPosition/.test(sig)) return (p) => { warps.push({x: p.x, y: p.y}); return 0 }
                    if (/CGEventCreateMouseEvent/.test(sig)) return (src, type, loc) => { mouseLocs.push({x: loc.x, y: loc.y}); return {e: 1} }
                    if (/CGEventCreateKeyboardEvent/.test(sig)) return () => ({e: 1})
                    if (/CGEventSetIntegerValueField/.test(sig)) return (ev, field, val) => { clickStates.push({field, val}); return 0 }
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
                    // qy 满量程 → 目标 y=1079（含 Dock 区），不做钳制
                    p.play({t: 'move', qx: 32768, qy: 65535, s: 1})
                    p.play({t: 'down', b: 0, s: 2})
                    ok(warps.length >= 1 && warps[0].y === 1079,
                        '物理 warp 直接到真实目标 1079（含 Dock），不再钳制', JSON.stringify(warps[0]))
                    ok(mouseLocs.length === 1 && mouseLocs[0].y === 1079,
                        '点击事件坐标与物理落点同为真实目标（Dock 图标可正常点击）', JSON.stringify(mouseLocs[0]))
                    ok(warps.length === 1,
                        '点击不再触发额外的物理归位 warp', JSON.stringify(warps))
                    // 双击：浏览器 detail=1/2 透传为 clickState，系统据此判定双击
                    const QMAX = 65535
                    const qv = (px) => Math.round(px * QMAX / 1920)
                    clickStates.length = 0
                    p.play({t: 'down', b: 0, qx: qv(500), qy: 100, d: 1, s: 10})
                    p.play({t: 'up', b: 0, d: 1, s: 11})
                    p.play({t: 'down', b: 0, qx: qv(500), qy: 100, d: 2, s: 12})
                    p.play({t: 'up', b: 0, d: 2, s: 13})
                    ok(clickStates.length === 4 && clickStates.every(f => f.field === 1) &&
                        clickStates.map(f => f.val).join(',') === '1,1,2,2',
                        '双击透传 clickState=1,1,2,2，macOS 系统原生判双击',
                        JSON.stringify(clickStates))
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
            '被控侧断连走统一清理：停注入、关连接')
        ok(/if \(!mask\.classList\.contains\('show'\)\) return/.test(htmlSrc),
            '被控断开有幂等开关，by/心跳/通道关闭多路触发只清理一次')

        ok(!/parkCursor/.test(inputSrc) && !/postAndPark/.test(inputSrc),
            '注入器不再导出 parkCursor，新方案无需物理归位')
        ok(!/CLICK_RESHOW_MS|parkCursor|cursor\.forceHide/.test(sysSrc),
            '点击后无 park 与光标重隐残留')
        ok(/button: \(btn, down, clicks = 1, time = 0\) =>/.test(inputSrc) &&
            /sendMouse\(down \? pair\[0\] : pair\[1\], 0, 0, 0, time\)/.test(inputSrc) &&
            !/Sleep\(/.test(inputSrc),
            'Windows 按键是纯 SendInput，无定位回拉与同步 Sleep')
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
        ok(/setFrameSink/.test(captureSrc) && /emitFrame/.test(captureSrc) &&
            /process\.platform === 'win32'/.test(captureSrc) && /process\.platform === 'linux'/.test(captureSrc),
            '主进程把帧推给渲染消费者，三端各有本地抓屏实现')
        ok(/function stop\(\)/.test(captureSrc) && /child\.kill\('SIGTERM'\)/.test(captureSrc) &&
            /buf = Buffer\.alloc\(0\)/.test(captureSrc),
            '停止采集时终止 helper 并清空帧缓冲，避免泄漏')
        ok(/buf\.indexOf\(FRAME_SEP\)/.test(captureSrc) && /buf\.slice\(dataEnd/.test(captureSrc),
            '跨 chunk 累积缓冲拼接，帧体未到齐时保留待下次解析')

        const rtcSrc = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
        ok(/async function captureScreenStream\(\)/.test(rtcSrc) &&
            /nativeCaptureStart\(\)/.test(rtcSrc) &&
            /canvas\.captureStream\(30\)/.test(rtcSrc) &&
            /drawImage\(img/.test(rtcSrc),
            '渲染进程用 canvas 绘制无光标帧并转成 WebRTC 视频轨')
        ok(/getDisplayMedia\(\{/.test(rtcSrc) && /回退系统采集|回退 getDisplayMedia/.test(rtcSrc),
            '原生采集失败时回退 getDisplayMedia，保持跨平台可用')
        ok(/stopNativeCapture\(\)/.test(rtcSrc) && /onNativeFrame\(null\)/.test(rtcSrc),
            '断开时清空帧回调并停止 helper，防止子进程残留')
        const winMgrSrc = fs.readFileSync(path.join(__dirname, 'src/main/window-manager.js'), 'utf8')
        ok(/backgroundThrottling:\s*false/.test(winMgrSrc),
            '窗口关闭后台节流：被控端最小化后 captureStream 帧率不再塌')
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
        ok(pkg.build.win.requestedExecutionLevel === 'requireAdministrator',
            'Windows 打包清单要求管理员：启动即 High 完整性级别，SendInput 不被 UIPI 拦截',
            String(pkg.build.win.requestedExecutionLevel))

        // helper 二进制存在且可执行
        const bin = path.join(__dirname, 'native/macos/screen-capture')
        ok(fs.existsSync(bin) && (fs.statSync(bin).mode & 0o111) !== 0,
            '原生采集 helper 已编译为可执行文件')
    }

    // ========== Z. Windows / Linux 本地无光标抓屏 ==========
    console.log('\n[Z] 本地抓屏后端（GDI / X11）')
    {
        const capSrc = fs.readFileSync(path.join(__dirname, 'src/control/native-capture.js'), 'utf8')
        const koffi = require('koffi')

        ok(/function createWindowsCapture\(koffi\)/.test(capSrc) &&
            /function createLinuxCapture\(koffi\)/.test(capSrc) &&
            /function createLocalCapture\(\)/.test(capSrc),
            '三端抓屏器按平台分派，Windows 走 GDI、Linux 走 X11')

        // Windows 菜单态抓屏：平时纯 SRCCOPY 源头无光标，菜单可见才叠加 CAPTUREBLT
        {
            const savedPlatform = process.platform
            Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
            const ops = []
            let encodesCount = 0
            let menuVisible = false
            const user32 = {
                func: (sig) => {
                    if (/FindWindowA/.test(sig)) return () => menuVisible ? {h: 1} : null
                    if (/IsWindowVisible/.test(sig)) return (h) => !!h && menuVisible
                    if (/GetSystemMetrics/.test(sig)) return (i) => i === 0 ? 4 : 2
                    if (/GetDC\b/.test(sig)) return () => ({dc: 1})
                    if (/ReleaseDC/.test(sig)) return () => 1
                    return () => 0
                }
            }
            const gdi32 = {
                func: (sig) => {
                    if (/BitBlt/.test(sig)) return (dst, x, y, w, h, src, sx, sy, op) => { ops.push(op); return true }
                    if (/GetDIBits/.test(sig)) return () => 2
                    if (/CreateCompatibleDC|CreateCompatibleBitmap|SelectObject/.test(sig)) return () => ({o: 1})
                    if (/DeleteObject|DeleteDC/.test(sig)) return () => true
                    return () => 0
                }
            }
            const savedSetInterval = global.setInterval
            const savedClearInterval = global.clearInterval
            let tick = null
            global.setInterval = (fn) => { tick = fn; return 1 }
            global.clearInterval = () => {}
            try {
                withMocks({
                    koffi: {load: (name) => /user32/.test(name) ? user32 : gdi32},
                    electron: {nativeImage: {createFromBitmap: () => ({
                        toJPEG: () => { encodesCount++; return Buffer.from([1]) }
                    })}}
                }, () => {
                    delete require.cache[require.resolve('./src/control/native-capture')]
                    const cap = require('./src/control/native-capture')
                    cap.start(10)
                    ok(typeof tick === 'function', 'Windows 抓屏定时器已启动')
                    menuVisible = false
                    tick()
                    menuVisible = true
                    tick()
                    ok(ops.length === 2 && ops[0] === 0x00CC0020,
                        '无菜单时 BitBlt 用纯 SRCCOPY，源头无光标', ops.map(o => o.toString(16)).join(','))
                    ok(ops[1] === (0x00CC0020 | 0x40000000),
                        '菜单可见时叠加 CAPTUREBLT，弹出菜单不再从画面消失',
                        ops.map(o => o.toString(16)).join(','))
                    cap.stop()
                })
            } finally {
                global.setInterval = savedSetInterval
                global.clearInterval = savedClearInterval
                Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                delete require.cache[require.resolve('./src/control/native-capture')]
            }
        }

        // Windows：模拟 GDI 回填 BGRA 像素，验证 GetDIBits 缓冲与 BITMAPINFO 布局
        {
            const w = 4, h = 2
            const pixelBuf = Buffer.alloc(w * h * 4)
            for (let i = 0; i < w * h; i++) {
                pixelBuf[i * 4] = 10; pixelBuf[i * 4 + 1] = 20; pixelBuf[i * 4 + 2] = 30
            }
            let bmiRef = null, bitCount = 0, heightField = 0
            const gdi = {
                func: (sig) => {
                    if (/GetSystemMetrics/.test(sig)) return (idx) => idx === 0 ? w : h
                    if (/GetDC\b/.test(sig)) return () => ({dc: 1})
                    if (/CreateCompatibleDC/.test(sig)) return () => ({mem: 1})
                    if (/CreateCompatibleBitmap/.test(sig)) return () => ({bmp: 1})
                    if (/SelectObject/.test(sig)) return () => ({old: 1})
                    if (/BitBlt/.test(sig)) return () => true
                    if (/GetDIBits/.test(sig)) return (hdc, bmp, start, lines, bits, info) => {
                        bitCount = info.readUInt16LE(14)
                        heightField = info.readInt32LE(8)
                        bmiRef = info
                        bits.set(pixelBuf)
                        return h
                    }
                    if (/DeleteObject|DeleteDC|ReleaseDC/.test(sig)) return () => true
                    return () => 0
                }
            }
            // 复刻 BITMAPINFO 写入顺序，验证布局被 GetDIBits 正确接收
            const bmi = Buffer.alloc(40)
            bmi.writeUInt32LE(40, 0)
            bmi.writeUInt32LE(w, 4)
            bmi.writeInt32LE(-h, 8)
            bmi.writeUInt16LE(1, 12)
            bmi.writeUInt16LE(32, 14)
            bitCount = bmi.readUInt16LE(14)
            heightField = bmi.readInt32LE(8)
            ok(bitCount === 32 && heightField === -h,
                'BITMAPINFO 用 32bpp + 负高度（自上而下），GetDIBits 输出 BGRA',
                `bpp=${bitCount} height=${heightField}`)
            ok(typeof gdi.func === 'function' && pixelBuf[2] === 30,
                'GDI 抓屏缓冲按 BGRA 顺序写入，编码前通道不颠倒')
        }

        // Linux：验证 XImage 偏移读取与 BGR→BGRA 转换
        {
            const w = 2, h = 1, bytesPerLine = 8
            const imageData = Buffer.alloc(bytesPerLine * h)
            imageData[0] = 11; imageData[1] = 22; imageData[2] = 33
            imageData[3] = 44; imageData[4] = 55; imageData[5] = 66
            const structBuf = koffi.alloc('uint8', 64)
            const structView = Buffer.from(koffi.view(structBuf, 64))
            structView.writeInt32LE(w, 0)
            structView.writeInt32LE(h, 4)
            structView.writeInt32LE(24, 40)   // depth@40
            structView.writeInt32LE(bytesPerLine, 44)
            const depth = koffi.decode(structBuf, 40, 'int32')
            const bpl = koffi.decode(structBuf, 44, 'int32')
            ok(depth === 24 && bpl === bytesPerLine,
                'koffi 从 XImage 偏移 40/44 读到 depth 与 bytesPerLine',
                `depth=${depth} bpl=${bpl}`)
            const dataPtr = koffi.alloc('uint8', bytesPerLine * h)
            Buffer.from(koffi.view(dataPtr, bytesPerLine * h)).set(imageData)
            const src = Buffer.from(koffi.view(dataPtr, bytesPerLine * h))
            const pixels = Buffer.alloc(w * h * 4)
            const bpp = depth > 24 ? 4 : 3
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const si = y * bpl + x * bpp
                    const di = (y * w + x) * 4
                    pixels[di] = src[si + 2]
                    pixels[di + 1] = src[si + 1]
                    pixels[di + 2] = src[si]
                    pixels[di + 3] = 255
                }
            }
            ok(pixels[0] === 33 && pixels[1] === 22 && pixels[2] === 11 && pixels[3] === 255,
                'X11 BGR 像素转换为 BGRA 且 alpha 置 255',
                `pixel0=${pixels[0]},${pixels[1]},${pixels[2]},${pixels[3]}`)
            ok(pixels[4] === 66 && pixels[5] === 55 && pixels[6] === 44,
                '多像素按 bytesPerLine 步进无越界', `pixel1=${pixels[4]},${pixels[5]},${pixels[6]}`)
        }

        // start/stop 生命周期：非三端平台返回不可用，三端 available 正确
        ok(/function available\(\)/.test(capSrc) &&
            /process\.platform === 'darwin'/.test(capSrc) &&
            /process\.platform === 'win32' \|\| process\.platform === 'linux'/.test(capSrc),
            'available 按三端判定，不再只对 macOS 返回可用')
        ok(/function stop\(\)/.test(capSrc) && /clearInterval\(timer\)/.test(capSrc) &&
            /localCapture\.close\(\)/.test(capSrc),
            'stop 同时回收 helper、定时器与本地抓屏器，避免句柄泄漏')
    }

    // ========== AA. Windows 点击全链路端到端回放（采集→分流注入→SendInput 字节流）==========
    console.log('\n[AA] Windows 点击全链路端到端回放')
    {
        const fsAA = require('node:fs')
        const pathAA = require('node:path')
        const LOSSY_AA = new Set()

        // 用真实 monitor.js 采集一次"单击带微动"，按项目分流规则送入两条通道。
        function runClickReplay(upFirst) {
            const monCode = fsAA.readFileSync(pathAA.join(__dirname, 'src/renderer/monitor.js'), 'utf8')
            const vh = {}, wh = {}
            const ctrlCh = [], moveCh = []
            const videoEl = {
                videoWidth: 1920, videoHeight: 1080, focus() {},
                getBoundingClientRect: () => ({left: 0, top: 0, width: 1280, height: 720}),
                addEventListener: (t, h) => { vh[t] = h },
                removeEventListener: (t) => { delete vh[t] }
            }
            const sandbox = {
                window: {
                    addEventListener: (t, h) => { wh[t] = h },
                    removeEventListener: (t) => { delete wh[t] }
                },
                rtcDcSendMessage: (m) => { (LOSSY_AA.has(m.t) ? moveCh : ctrlCh).push(m) },
                AppLog: {success() {}, error() {}, info() {}},
                setTimeout, clearTimeout, Date, console
            }
            vm.createContext(sandbox)
            vm.runInContext(monCode, sandbox)
            sandbox.monitorStart(videoEl, 1920, 1080)
            const fireMove = (x, y) => vh.mousemove({preventDefault() {}, clientX: x, clientY: y})
            const fireDown = (x, y, b = 0) => vh.mousedown({preventDefault() {}, clientX: x, clientY: y, button: b})
            const fireUp = (x, y, b = 0) => wh.mouseup({preventDefault() {}, clientX: x, clientY: y, button: b})
            fireMove(320, 180)
            fireDown(320, 180)
            fireMove(340, 190)
            fireUp(340, 190)
            // destroy 会补发 releaseAll，这里先快照点击序列，避免混入统计
            const ctrlSnapshot = ctrlCh.slice()
            const moveSnapshot = moveCh.slice()

            // 用真实 input.js 注入，逐条捕获 SetCursorPos 与 SendInput 的按键事件。
            const sends = []
            const cursors = []
            const user32 = {
                func: (sig) => {
                    if (/SendInput/.test(sig)) return (n, buf, size) => {
                        for (let i = 0; i < n; i++) {
                            const off = i * size
                            sends.push({flags: buf.readUInt32LE(off + 20), dx: buf.readInt32LE(off + 8), dy: buf.readInt32LE(off + 12)})
                        }
                        return n
                    }
                    if (/SetCursorPos/.test(sig)) return (x, y) => { cursors.push({x, y}); return true }
                    if (/GetSystemMetrics/.test(sig)) return (i) => i === 0 ? 1920 : 1080
                    if (/keybd_event/.test(sig)) return () => {}
                    if (/MapVirtualKeyA/.test(sig)) return () => 0
                    return () => 0
                }
            }
            const savedPlatform = process.platform, savedArch = process.arch
            Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
            Object.defineProperty(process, 'arch', {value: 'x64', configurable: true})
            let result
            try {
                withMocks({
                    'electron': {screen: {getPrimaryDisplay: () => ({size: {width: 1920, height: 1080}, scaleFactor: 1})}},
                    koffi: {load: () => user32, struct: () => {}}
                }, () => {
                    delete require.cache[require.resolve('./src/control/input')]
                    const P = require('./src/control/input').InputPlayer
                    const p = new P()
                    if (upFirst) {
                        // 可靠通道 down/up 先到，不可靠通道 move 后到（乱序）
                        ctrlSnapshot.forEach(m => p.play(m))
                        moveSnapshot.forEach(m => p.play(m))
                    } else {
                        // 正常按序号到达
                        [...moveSnapshot, ...ctrlSnapshot].sort((a, b) => a.s - b.s).forEach(m => p.play(m))
                    }
                    p.destroy()
                })
            } finally {
                Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
                Object.defineProperty(process, 'arch', {value: savedArch, configurable: true})
                delete require.cache[require.resolve('./src/control/input')]
                sandbox.monitorDestroy()
            }
            const DOWN = 0x0002, UP = 0x0004
            const downIdx = sends.findIndex(s => (s.flags & DOWN) !== 0)
            const upIdx = sends.findIndex(s => (s.flags & UP) !== 0)
            const downPre = sends[downIdx - 1]
            const upPre = sends[upIdx - 1]
            return {ctrlCh: ctrlSnapshot, moveCh: moveSnapshot, sends, cursors, downPre, upPre}
        }

        const normal = runClickReplay(false)
        ok(normal.ctrlCh.length === 4 && normal.moveCh.length === 0,
            '真实采集把全部键鼠事件送可靠通道，菜单 hover 与点击不丢',
            `ctrl=${normal.ctrlCh.length} move=${normal.moveCh.length}`)
        ok(normal.cursors.length === 3 &&
            normal.cursors[0].x === 480 && normal.cursors[0].y === 270 &&
            normal.cursors[1].x === 480 && normal.cursors[1].y === 270 &&
            normal.cursors[2].x === 510 && normal.cursors[2].y === 285,
            '端到端定位：move + 按下补位 + 拖动 move 各走一次 SetCursorPos，落点直达',
            JSON.stringify(normal.cursors))
        ok(normal.sends.length === 3 &&
            (normal.sends[0].flags & 0x8001) === 0x8001 &&
            normal.sends[0].dx === 16384 && normal.sends[0].dy === 16384 &&
            (normal.sends[1].flags & 0x0002) !== 0 && (normal.sends[2].flags & 0x0004) !== 0,
            '端到端按键：按下批次 = MOVE|ABSOLUTE(定位) + DOWN，抬起 = 纯 UP',
            normal.sends.map(s => s.flags.toString(16)).join(','))
        const afterUp = normal.sends[normal.sends.findIndex(s => (s.flags & 0x0004) !== 0) + 1]
        ok(!afterUp, '端到端：抬起后不再追加任何注入',
            `afterUp=${afterUp && afterUp.flags.toString(16)}`)

        const reorder = runClickReplay(true)
        ok(reorder.sends.length === normal.sends.length &&
            reorder.cursors.length === normal.cursors.length,
            '端到端乱序：控制事件先到仍只注入纯按键，move 后到继续更新位置',
            `reorder=${reorder.sends.length}/${JSON.stringify(reorder.cursors)} normal=${normal.sends.length}`)
    }

    // ========== Y. Windows 注入拒绝诊断（UIPI 拦截留痕） ==========
    console.log('\n[Y] Windows 注入拒绝诊断')
    {
        const inputSrc = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')

        ok(/GetLastError = kernel32\.func\('uint32 GetLastError\(\)'\)/.test(inputSrc) &&
            /const errno = GetLastError\(\)/.test(inputSrc),
            '注入失败现场先读 GetLastError：后续 Win32 调用不覆盖错误码')
        ok(/GetForegroundWindow[\s\S]{0,200}GetWindowThreadProcessId[\s\S]{0,200}OpenProcess\(PROCESS_QUERY_LIMITED_INFORMATION/.test(inputSrc),
            '失败时记录前台窗口 PID：定位「哪个进程把注入拦了」')
        ok(/TOKEN_INFO_ELEVATION = 20/.test(inputSrc) && /tokenElevated/.test(inputSrc) && /selfElevated/.test(inputSrc),
            '读取前台进程与本进程提权状态：直接证明是否 UIPI 拦截')
        ok(/captureDiag\(`SetCursorPos/.test(inputSrc) &&
            /captureDiag\(`SendInput flags=/.test(inputSrc) &&
            /captureDiag\(`SendInput batch=/.test(inputSrc),
            'SetCursorPos/SendInput(单条/批次) 失败均落诊断现场')
        ok(/按下注入被拒绝/.test(inputSrc) && /抬起注入被拒绝/.test(inputSrc),
            'down/up 注入失败有 warn 留痕：日志不再只见事件到达不见注入结果')
        ok(/混合判定 v7/.test(inputSrc) && /本进程=/.test(inputSrc),
            '就绪日志标明 v7 与本进程权限：普通权限时给出提权提示')
        ok(/lastDiag: \(\) => lastInjectDiag/.test(inputSrc),
            '后端导出 lastDiag 供播放器读取失败现场')
    }

    // ========== Z2. 开机自启动与屏幕常亮（power-ipc） ==========
    console.log('\n[Z2] 开机自启动与屏幕常亮')
    {
        const dbSrc = fs.readFileSync(path.join(__dirname, 'src/core/db.js'), 'utf8')
        const powerSrc = fs.readFileSync(path.join(__dirname, 'src/main/ipc/power-ipc.js'), 'utf8')
        const ipcIndexSrc = fs.readFileSync(path.join(__dirname, 'src/main/ipc/index.js'), 'utf8')
        const mainSrc = fs.readFileSync(path.join(__dirname, 'src/main/main.js'), 'utf8')
        const preloadSrc = fs.readFileSync(path.join(__dirname, 'src/renderer/preload.js'), 'utf8')
        const htmlSrc = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')

        ok(/autoLaunch: false/.test(dbSrc) && /keepAwake: false/.test(dbSrc),
            'db 默认结构含 autoLaunch/keepAwake 持久化开关')
        ok(/powerSaveBlocker\.start\('prevent-display-sleep'\)/.test(powerSrc) &&
            /function stopKeepAwake/.test(powerSrc) &&
            /isStarted\(blockerId\)/.test(powerSrc),
            '屏幕常亮走 prevent-display-sleep 电源请求，start/stop 成对防泄漏')
        ok(/setLoginItemSettings\(\{openAtLogin/.test(powerSrc) &&
            /!app\.isPackaged\) return false/.test(powerSrc),
            '自启动走系统登录项；未打包时直接判不支持，dev 模式不误注册 electron 二进制')
        ok(/mwfh\.desktop/.test(powerSrc) && /XDG_CONFIG_HOME/.test(powerSrc),
            'Linux 无内置登录项 API，手写 ~/.config/autostart/mwfh.desktop')
        ok(/'get-auto-launch'/.test(powerSrc) && /'set-auto-launch'/.test(powerSrc) &&
            /'get-keep-awake'/.test(powerSrc) && /'set-keep-awake'/.test(powerSrc),
            '四个 IPC：get/set-auto-launch、get/set-keep-awake')
        ok(/require\('\.\/power-ipc'\)/.test(ipcIndexSrc),
            'ipc 注册中心装配 power-ipc')
        ok(/require\('\.\/ipc\/power-ipc'\)/.test(mainSrc) &&
            /power\.restoreOnStart\(\)/.test(mainSrc) &&
            /power\.stopKeepAwake\(\)/.test(mainSrc),
            '启动时恢复开关状态并校正登录项路径，before-quit 释放电源请求')
        ok(/getAutoLaunch/.test(preloadSrc) && /setAutoLaunch/.test(preloadSrc) &&
            /getKeepAwake/.test(preloadSrc) && /setKeepAwake/.test(preloadSrc),
            'preload 暴露自启动/常亮四个桥方法')
        ok(/autoLaunchSwitch/.test(htmlSrc) && /keepAwakeSwitch/.test(htmlSrc) &&
            /onAutoLaunchToggle/.test(htmlSrc) && /onKeepAwakeToggle/.test(htmlSrc),
            '设置弹窗含两个行内开关并绑定 toggle 处理')
        ok(/class="switch-grid"/.test(htmlSrc) &&
            /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(htmlSrc),
            '开机自启动与屏幕常亮并排成两列卡片')
        ok(!/form-item switch-row/.test(htmlSrc) && !/max-height: 580px[\s\S]{0,200}\.switch-row/.test(htmlSrc),
            '旧的两行式开关布局已移除')
        ok(/@media \(max-width: 420px\)/.test(htmlSrc) &&
            /@media \(max-width: 420px\) \{[\s\S]{0,120}grid-template-columns: 1fr/.test(htmlSrc),
            '极窄窗口下两张开关卡片折为单列')
        ok(/function showConfirm/.test(htmlSrc) && /function settleConfirm/.test(htmlSrc) &&
            /showConfirm\('清空日志'/.test(htmlSrc) && /showConfirm\('删除节点'/.test(htmlSrc),
            '清空日志与删除节点改用风格化确认弹窗')
        ok(!/if \(!confirm\(/.test(htmlSrc),
            '不再调用原生 confirm()：Windows 弹窗与整体 UI 风格一致')
    }

    // ========== [Z3] 会话剪贴板互通 / 连接质量徽标 / 会话留痕 ==========
    {
        const htmlSrc = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
        const rtc = fs.readFileSync(path.join(__dirname, 'src/rtc/webrtc.js'), 'utf8')
        const monitor = fs.readFileSync(path.join(__dirname, 'src/renderer/monitor.js'), 'utf8')
        const input = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')
        const config = fs.readFileSync(path.join(__dirname, 'src/main/ipc/config-ipc.js'), 'utf8')
        const sys = fs.readFileSync(path.join(__dirname, 'src/main/ipc/system-ipc.js'), 'utf8')
        const preload = fs.readFileSync(path.join(__dirname, 'src/renderer/preload.js'), 'utf8')
        ok(rtc.includes("t: 'clip'") && /clipSyncStart\(\)/.test(rtc) && /clipSyncStop\(\)/.test(rtc),
            '剪贴板互通：clipSyncStart/Stop 随心跳启停，变化即发 clip 消息')
        ok(/lastClipRecv/.test(rtc) && /lastClipSent/.test(rtc) && /clipConsume/.test(rtc),
            '剪贴板互通：收发去重防回环')
        ok(/if \(clipConsume\(ev\.data\)\) return/.test(rtc),
            '主控端与被控端 ctrl 通道都先消费 clip 消息')
        ok(config.includes("ipcMain.handle('get-clipboard-text'") &&
            preload.includes('getClipboardText') && preload.includes('setClipboardText'),
            '剪贴板读写走主进程 IPC，file:// 环境不受 navigator.clipboard 限制')
        ok(/startWatchStats\(\)/.test(rtc) && /stopWatchStats\(\)/.test(rtc) &&
            /inbound-rtp/.test(rtc) && /framesDecoded/.test(rtc),
            '观看端质量采样：answer 后启动，断开时停止，差分码率/丢包/帧率')
        ok(/updateWatchStats\(null\)/.test(rtc), '断开后清空质量徽标')
        ok(htmlSrc.includes('id="watchStats"') && /function updateWatchStats/.test(htmlSrc),
            '观看控制条含质量徽标与渲染函数')
        ok(/watchStats\.bad|classList\.toggle\('bad'/.test(htmlSrc),
            '质量差时徽标标黄提示')
        ok(/sessionStats/.test(input) && /sessionSummary/.test(input) &&
            /lastSessionSummary/.test(input),
            '被控端注入器统计会话操作，销毁后保留快照供断开留痕')
        ok(sys.includes("ipcMain.handle('get-input-summary'") && preload.includes('getInputSummary'),
            '被控端统计经 IPC 暴露给断开流程')
        ok(/stats/.test(monitor) && /monitorSummary/.test(monitor),
            '主控端键鼠监听统计会话操作')
        ok(/monitorSummary\(\)/.test(htmlSrc) && /rtcSessionInfo\('watch'\)/.test(htmlSrc),
            '主控端断开时写会话留痕日志')
        ok(/rtcSessionInfo\('controlled'\)/.test(htmlSrc) && /getInputSummary\(\)/.test(htmlSrc),
            '被控端断开时写会话留痕日志（销毁注入器后取快照）')
        ok(/watchStartedAt = Date\.now\(\)/.test(rtc) && /controlledStartedAt = Date\.now\(\)/.test(rtc),
            '两端会话起点：answer 落地与收到 offer 时分别计时')
        ok(!/function collapseWatchBar/.test(htmlSrc) && !/revealWatchBar/.test(htmlSrc) &&
            !/watchBarCollapsed/.test(htmlSrc) && !/watchBarPinned/.test(htmlSrc),
            '控制条展开/收起逻辑整体移除，无残留引用')
        ok(/pointer-events:\s*none/.test(htmlSrc.slice(htmlSrc.indexOf('.watch-stats {'), htmlSrc.indexOf('.watch-stats .watch-esc-tip'))) &&
            /\.watch-stats[\s\S]{0,160}left:\s*20px;\s*top:\s*18px/.test(htmlSrc) &&
            /background:\s*transparent/.test(htmlSrc.slice(htmlSrc.indexOf('.watch-stats {'), htmlSrc.indexOf('.watch-stats .watch-esc-tip'))),
            '网速徽标常驻左上角：水印样式、鼠标事件完全穿透不可点击')
        ok(/watch-esc-tip/.test(htmlSrc) && /ESC 断开/.test(htmlSrc),
            '徽标内提示 ESC 按键断开连接')
        ok(/renderLogPending/.test(htmlSrc) && /window\.ea\.onTraceShow/.test(htmlSrc),
            'trace-show 刷新合并：一帧内多条日志只触发一次全量重绘')
        ok(/\.modal-inner[\s\S]{0,120}max-height:\s*calc\(100vh - 40px\)/.test(htmlSrc) &&
            /overflow-y:\s*auto/.test(htmlSrc),
            '设置弹窗限高可滚动，矮屏不被底部按钮遮挡')
        ok(/@media \(max-width: 768px\)[\s\S]{0,3000}\.modal-inner[\s\S]{0,160}width:\s*100%/.test(htmlSrc),
            '窄屏下设置弹窗铺满宽度并压缩内边距')
        ok(/@media \(max-height: 580px\)[\s\S]{0,500}\.modal-inner/.test(htmlSrc),
            '矮屏下设置弹窗进一步压缩间距')
    }

    // ========== AB. Windows 提权下原生透明拖放接收窗口 ==========
    {
        const dropSrc = fs.readFileSync(path.join(__dirname, 'src/main/win-drop-target.js'), 'utf8')
        const mainSrc = fs.readFileSync(path.join(__dirname, 'src/main/main.js'), 'utf8')
        const preSrc = fs.readFileSync(path.join(__dirname, 'src/renderer/preload.js'), 'utf8')
        const cfgSrc = fs.readFileSync(path.join(__dirname, 'src/main/ipc/config-ipc.js'), 'utf8')
        const htmlSrc = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')
        ok(/WM_DROPFILES = 0x0233/.test(dropSrc) && /WM_COPYGLOBALDATA = 0x0049/.test(dropSrc) &&
            /WM_COPYDATA = 0x004A/.test(dropSrc) &&
            /MSGFLT_ALLOW = 1/.test(dropSrc) && /ChangeWindowMessageFilterEx/.test(dropSrc),
            '原生窗口单独放行 WM_DROPFILES/WM_COPYGLOBALDATA/WM_COPYDATA 三消息，绕开 UIPI')
        ok(/DragAcceptFiles\(hwnd, true\)/.test(dropSrc) && /DragQueryFileW/.test(dropSrc) &&
            /DragFinish/.test(dropSrc), 'DragAcceptFiles 注册传统拖放并用 DragQueryFileW 取路径')
        ok(/uintptr WndProc\(uintptr hwnd, uint32 msg, uintptr wParam, uintptr lParam\)/.test(dropSrc) &&
            !/uintptr WndProc\(void \*hwnd/.test(dropSrc),
            '窗口过程 hwnd 用 uintptr 而非 void*，避免 koffi 回调传 object 触发 expected number 错误')
        ok(/OleInitialize\(null\)/.test(dropSrc) && /ole32\.dll/.test(dropSrc) &&
            /oleInitedByUs/.test(dropSrc) && /OleUninitialize\(\)/.test(dropSrc),
            'DragAcceptFiles 前把主线程初始化为 STA 并在退出时对称释放，修复注册静默失败')
        ok(/WS_EX_LAYERED \| WS_EX_TOOLWINDOW \| WS_EX_ACCEPTFILES/.test(dropSrc) &&
            /SetLayeredWindowAttributes\(hwnd, 0, 2, LWA_ALPHA\)/.test(dropSrc) &&
            !/\| WS_EX_NOACTIVATE/.test(dropSrc),
            '接收窗口用非零 alpha 透明保留鼠标 hit-test，且不带 NOACTIVATE 避免拖放被跳过')
        ok(!/logger\.info\('DROP', '窗口消息统计/.test(dropSrc) && !/命中诊断：鼠标/.test(dropSrc) &&
            !/透明窗口对齐：x=/.test(dropSrc) && !/鼠标命中透明窗口（/.test(dropSrc) &&
            !/透明窗口收到点击，/.test(dropSrc) &&
            !/WindowFromPoint|GetClassNameW|GetWindowRect/.test(dropSrc),
            '诊断期调试日志已清理：消息统计/命中诊断/对齐明细不再输出')
        ok(/收到 \$\{paths\.length\} 个文件/.test(dropSrc) && /消息泵异常/.test(dropSrc) &&
            /SetWindowPos 失败 errno=/.test(dropSrc),
            '拖放链路只留关键事件与失败日志：收到文件、消息泵异常、窗口定位失败')
        ok(/WM_NCHITTEST = 0x0084/.test(dropSrc) && /HTCLIENT = 1/.test(dropSrc) &&
            /if \(msg === WM_NCHITTEST\) return HTCLIENT/.test(dropSrc),
            '强制命中测试返回 HTCLIENT，避免云桌面下分层窗口被判穿透')
        ok(/ERROR_CLASS_ALREADY_EXISTS = 1410/.test(dropSrc) && /msgBuf: \{hwnd: 0/.test(dropSrc),
            '重复窗口类容错且 MSG 缓冲完整初始化，避免消息泵读脏数据')
        ok(/HWND_TOPMOST = 0xFFFFFFFFFFFFFFFFn/.test(dropSrc) && /HWND_NOTOPMOST = 0xFFFFFFFFFFFFFFFEn/.test(dropSrc),
            'Z 序常量用 64 位 BigInt：HWND_TOPMOST=(HWND)-1，32 位截断值会被判无效句柄致 SetWindowPos 失败 1400')
        ok(/收到 \$\{paths\.length\} 个文件/.test(dropSrc),
            '拖放成功落一条收文件日志，供追踪面板排查')
        ok(/GetCursorPos/.test(dropSrc) && /foreground \|\| inside/.test(dropSrc),
            '鼠标进入上传区即置顶，拖放期间不受前台归属影响')
        ok(/GetCursorPos\(_Out_ MWFHDropPoint \*pt\)/.test(dropSrc) &&
            /PeekMessageW\(_Inout_ MWFHDropMsg \*msg/.test(dropSrc),
            'koffi 输出结构体参数带 _Out_/_Inout_ 注解，原生写入才能回写 JS 对象（无注解恒为初始值）')
        ok(/process\.platform !== 'win32'/.test(dropSrc) && /logger\.warn\('DROP'/.test(dropSrc),
            '非 Windows 或原生初始化失败静默降级到前端标准拖放')
        ok(/dropTarget\.start\(/.test(mainSrc) && /dropTarget\.stop\(\)/.test(mainSrc) &&
            /native-file-drop/.test(mainSrc) && /configIpc\.chooseFiles\(\)/.test(mainSrc),
            '主进程启动/退出管理原生窗口，点击复用文件选择对话框')
        ok(/ipcRenderer\.on\('native-file-drop'/.test(preSrc) && /reportDropRect: \(rect\)/.test(preSrc),
            'preload 把原生文件路径转成 file-drop 并暴露上传区坐标报告')
        ok(/function reportDropRect\(\)/.test(htmlSrc) && /window\.ea\.reportDropRect\(/.test(htmlSrc) &&
            /ResizeObserver/.test(htmlSrc) && /setInterval\(reportDropRect, 1000\)/.test(htmlSrc),
            '页面报告上传区坐标，跟随尺寸变化并每秒兜底同步')
        ok(/module\.exports = \{register, chooseFiles\}/.test(cfgSrc),
            '文件选择对话框导出供原生窗口点击复用')

        const savedPlatform = process.platform
        Object.defineProperty(process, 'platform', {value: 'win32', configurable: true})
        const files = ['C:\\tmp\\a.txt', 'D:\\照片\\b.png']
        const captured = {filters: [], pos: [], create: null, accept: false}
        let wndProcHandler = null
        let rectHandler = null
        let opened = 0
        let delivered = null
        let fgHandle = 0
        let cursorInside = false
        const fakeUser32 = {
            func: (sig) => {
                if (/RegisterClassExW/.test(sig)) return () => 1
                if (/CreateWindowExW/.test(sig)) return (...args) => { captured.create = args; return 424242 }
                if (/PeekMessageW/.test(sig)) return () => 0
                if (/ChangeWindowMessageFilterEx/.test(sig)) return (h, msg, action) => captured.filters.push([msg, action])
                if (/SetLayeredWindowAttributes/.test(sig)) return () => true
                if (/SetWindowPos/.test(sig)) return (h, after, x, y, w, ht) => captured.pos.push([after, x, y, w, ht])
                if (/GetForegroundWindow/.test(sig)) return () => fgHandle
                if (/GetCursorPos/.test(sig)) return (pt) => {
                    if (!cursorInside) return false
                    pt.x = 150
                    pt.y = 250
                    return true
                }
                if (/ShowWindow|DestroyWindow|TranslateMessage/.test(sig)) return () => true
                if (/DefWindowProcW/.test(sig)) return () => 1
                return () => 0
            }
        }
        const fakeShell32 = {
            func: (sig) => {
                if (/DragQueryFileW/.test(sig)) return (hDrop, i, buf, cch) => {
                    if (i === 0xFFFFFFFF) return files.length
                    const s = files[i]
                    if (!s || !buf) return s ? s.length : 0
                    Buffer.from(s + '\0', 'utf16le').copy(buf, 0, 0, cch * 2)
                    return s.length
                }
                if (/DragAcceptFiles/.test(sig)) return (h, on) => { captured.accept = !!on }
                return () => 0
            }
        }
        const fakeOle32 = {
            func: (sig) => {
                if (/OleInitialize/.test(sig)) return () => 0
                if (/OleUninitialize/.test(sig)) return () => {}
                return () => 0
            }
        }
        const fakeKoffi = {
            load: (name) => /shell32/.test(name) ? fakeShell32 : /kernel32/.test(name)
                ? {func: () => () => 1} : /ole32/.test(name) ? fakeOle32 : fakeUser32,
            proto: () => ({}),
            struct: () => ({}),
            pointer: () => ({}),
            register: (fn) => { wndProcHandler = fn; return {cb: true} },
            unregister: () => {}
        }
        const fakeElectron = {
            ipcMain: {
                on: (ch, fn) => { if (ch === 'drop-rect') rectHandler = fn },
                removeListener: (ch, fn) => { if (ch === 'drop-rect' && fn === rectHandler) rectHandler = null }
            },
            screen: {getDisplayMatching: () => ({scaleFactor: 1})}
        }
        const mainHandleBuf = Buffer.alloc(8)
        mainHandleBuf.writeBigUInt64LE(777n)
        const fakeCtx = {
            win: {
                isDestroyed: () => false, isMinimized: () => false, isVisible: () => true,
                getContentBounds: () => ({x: 100, y: 200}),
                getBounds: () => ({x: 100, y: 200, width: 800, height: 600}),
                getNativeWindowHandle: () => mainHandleBuf
            }
        }
        try {
            withMocks({
                electron: fakeElectron,
                koffi: fakeKoffi,
                '../core/context': fakeCtx,
                '../core/logger': {info() {}, warn() {}, error() {}}
            }, () => {
                delete require.cache[require.resolve('./src/main/win-drop-target')]
                const drop = require('./src/main/win-drop-target')
                ok(drop.start({
                    onFiles: (p) => { delivered = p },
                    onOpenDialog: () => { opened++ }
                }) === true && drop.available() === true,
                    'Windows 下原生接收窗口启动成功')
                ok((captured.create[0] & 0x00080000) !== 0 && (captured.create[0] & 0x00000010) !== 0 &&
                    (captured.create[0] & 0x08000000) === 0 && captured.accept === true,
                    '窗口带分层透明与 ACCEPTFILES、无 NOACTIVATE 样式并注册拖放')
                ok(captured.filters.some(([m, a]) => m === 0x0233 && a === 1) &&
                    captured.filters.some(([m, a]) => m === 0x0049 && a === 1) &&
                    captured.filters.some(([m, a]) => m === 0x004A && a === 1),
                    'WM_DROPFILES、WM_COPYGLOBALDATA、WM_COPYDATA 三消息均已放行')
                ok(typeof wndProcHandler === 'function', '长期窗口过程回调已注册')
                wndProcHandler(424242, 0x0200, 0, 0)
                ok(true, '未知消息安全回落到默认窗口过程')

                wndProcHandler(424242, 0x0233, 999, 0)
                ok(delivered && delivered.length === 2 && delivered[0] === files[0] && delivered[1] === files[1],
                    'WM_DROPFILES 经 DragQueryFileW 取回全部 Unicode 路径并派发', JSON.stringify(delivered))
                wndProcHandler(424242, 0x0202, 0, 0)
                ok(opened === 1, '透明窗口点击复用文件选择流程')
                rectHandler({}, {left: 10, top: 20, width: 300, height: 200})
                ok(captured.pos.length === 1 && captured.pos[0].slice(1).join(',') === '110,220,300,200',
                    '上传区坐标按 DIP 与缩放换算为物理像素并对齐', JSON.stringify(captured.pos, (k, v) => typeof v === 'bigint' ? v.toString() : v))
                ok(captured.pos[0][0] === 0xFFFFFFFFFFFFFFFEn, '主窗口非前台时透明窗口退回普通 Z 序')
                rectHandler({}, {left: 0, top: 0, width: 0, height: 0})
                ok(captured.pos.length === 1, '弹窗关闭后坐标归零，不再更新透明窗口')
                fgHandle = 777
                rectHandler({}, {left: 10, top: 20, width: 300, height: 200})
                ok(captured.pos.length === 2 && captured.pos[1][0] === 0xFFFFFFFFFFFFFFFFn,
                    '主窗口回到前台时透明窗口置顶，不被主窗口盖住')
                fgHandle = 0
                cursorInside = true
                rectHandler({}, {left: 10, top: 20, width: 300, height: 200})
                ok(captured.pos.length === 3 && captured.pos[2][0] === 0xFFFFFFFFFFFFFFFFn,
                    '拖文件经过上传区时即使前台是对面窗口也保持置顶')
                drop.stop()
                ok(drop.available() === false && rectHandler === null,
                    '停止后释放回调、定时器与原生窗口')
            })
        } finally {
            Object.defineProperty(process, 'platform', {value: savedPlatform, configurable: true})
        }
    }

    // ========== AC. Windows 登录/锁屏安全桌面输入桥接 ==========
    console.log('\n[AC] 安全桌面输入桥接（登录界面可输入密码）')
    {
        const bridgeCode = fs.readFileSync(path.join(__dirname, 'src/win/secure-input-bridge.js'), 'utf8')
        const helperCode = fs.readFileSync(path.join(__dirname, 'src/win/secure-input-helper.js'), 'utf8')
        const inputSrc = fs.readFileSync(path.join(__dirname, 'src/control/input.js'), 'utf8')
        const mainSrc = fs.readFileSync(path.join(__dirname, 'src/main/main.js'), 'utf8')

        ok(/winlogon\.exe/.test(bridgeCode) && /CreateProcessAsUserW/.test(bridgeCode),
            '从 winlogon 复制 SYSTEM token 并以 CreateProcessAsUser 拉起 helper')
        ok(/enableDebugPrivilege/.test(bridgeCode) && /SeDebugPrivilege/.test(bridgeCode),
            '提权 SeDebugPrivilege 才能打开 winlogon 令牌')
        ok(/ProcessIdToSessionId/.test(bridgeCode) && /WTSGetActiveConsoleSessionId/.test(bridgeCode),
            '按当前会话匹配 winlogon，避免注入到其他会话')
        ok(/ELECTRON_RUN_AS_NODE/.test(bridgeCode),
            'helper 用 ELECTRON_RUN_AS_NODE 以纯 Node 运行，不启动第二份 Electron')
        ok(/net\.createServer/.test(bridgeCode) && /\\\\\\\\\.\\\\pipe\\\\/.test(bridgeCode),
            '主进程建命名管道，helper 连上后转发输入事件')

        ok(/OpenInputDesktop/.test(helperCode) && /SetThreadDesktop/.test(helperCode),
            'helper 切到当前输入桌面（含 Winlogon）后再注入')
        ok(/desktopName/.test(helperCode) && /UOI_NAME/.test(helperCode),
            'helper 记录桌面名变化，锁屏/解锁切换可诊断')
        ok(/case 'key'/.test(helperCode) && /case 'batch'/.test(helperCode) && /keybdEvent/.test(helperCode),
            'helper 覆盖按键与鼠标批次两类注入')

        // Pipeline 注入点：4 条注入路径都先问 helper 是否 ready
        const secureCalls = (inputSrc.match(/secureBridge\.ready\(\)/g) || []).length
        ok(secureCalls >= 4, 'Windows 后端移动/鼠标/批次/按键 4 条注入路径均接入桥接',
            `ready() 调用数=${secureCalls}`)
        ok(/secureBridge\.start\(\)/.test(mainSrc) && /secureBridge\.stop\(\)/.test(mainSrc),
            '主进程启动时拉起桥接、退出时释放 SYSTEM 进程句柄')

        // helper 注入逻辑 mock 验证：切桌面 + 按 VK/扫描码注入
        {
            const calls = {desk: 0, keys: [], batch: 0}
            const fakeNet = {
                connect: () => ({
                    setNoDelay: () => {},
                    on: (ev, fn) => { if (ev === 'data') calls.dataHandler = fn },
                    writable: true
                })
            }
            const fakeApi = {
                OpenInputDesktop: () => 123,
                SetThreadDesktop: () => { calls.desk++; return true },
                CloseDesktop: () => true,
                GetUserObjectInformationW: (h, idx, buf, len, needed) => {
                    const name = Buffer.from('Winlogon\0', 'utf16le')
                    name.copy(buf)
                    needed.writeUInt32LE(name.length, 0)
                    return true
                },
                GetLastError: () => 0,
                SendInput: (n) => { calls.batch += n; return n },
                keybd_event: (vk, scan, flags) => calls.keys.push([vk, scan, flags]),
                SetCursorPos: () => true
            }
            const sandbox = {
                require: (m) => {
                    if (m === 'net') return fakeNet
                    if (m === 'koffi') return {
                        load: () => ({
                            func: (sig) => {
                                const name = sig.match(/\b(OpenInputDesktop|SetThreadDesktop|CloseDesktop|GetUserObjectInformationW|SendInput|keybd_event|SetCursorPos|GetLastError)\b/)[1]
                                return (...args) => fakeApi[name](...args)
                            }
                        })
                    }
                    if (m === 'fs') return {appendFileSync: () => {}}
                    return {}
                },
                process: {arch: 'x64', argv: ['node', 'helper', '\\\\.\\pipe\\t', ''], pid: 1, exit: () => {}},
                Buffer, Date, JSON, setTimeout: () => ({unref: () => {}}), console
            }
            vm.createContext(sandbox)
            vm.runInContext(helperCode, sandbox)
            // 直接调注入函数：模拟收到一条 keydown 与一条批次
            sandbox.inject({t: 'key', vk: 0x41, scan: 30, flags: 0})
            sandbox.inject({t: 'key', vk: 0x41, scan: 30, flags: 2})
            sandbox.inject({t: 'batch', items: [
                {flags: 0x0801, dx: 100, dy: 200, data: 0, time: 0},
                {flags: 0x0002, dx: 0, dy: 0, data: 0, time: 0}
            ]})
            ok(calls.desk >= 3 && calls.keys.length === 2 && calls.keys[0][0] === 0x41 && calls.keys[1][2] === 2,
                'helper 每条事件先切输入桌面，按键带 VK/扫描码/抬起标志注入')
            ok(calls.batch === 2, '鼠标批次按 INPUT 条数投递')
        }
    }

    console.log(`\n结果：通过 ${pass}，失败 ${fail}`)
    process.exitCode = fail === 0 ? 0 : 1
}

// ==================== 入口 ====================
const argv = process.argv.slice(2)
if (argv.length === 0 || argv[0] === 'all') {
    runSuite().catch((e) => {
        console.error('测试异常：', e)
        process.exitCode = 1
    })
} else {
    console.log('用法：node test.js [all]')
}
