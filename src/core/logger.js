'use strict'

/**
 * 主进程统一日志出口：各模块通过 debug/info/success/warn/error 写入，终端与开发者工具不输出。
 * 分级规则：debug < info < success < warn < error，debug 仅在 --debug 或 MWFH_DEBUG=1 时放行。
 * write() 先落库再推送渲染层，trace 结构固定为 {time, target, msg, type}。
 * 数据库未就绪时日志进入落库缓冲，bindDb() 后补写；窗口未就绪时进入推送缓冲，bindWindow() 后补发。
 * 主流程：main.js 注入数据库与窗口后调用 bindDb / bindWindow，退出前调用 unbindWindow。
 */

const ctx = require('./context')

const LEVEL_WEIGHT = {debug: 10, info: 20, success: 25, warn: 30, error: 40}
const LEVEL_TYPE = {
    debug: 'log-info',
    info: 'log-info',
    success: 'log-succ',
    warn: 'log-warn',
    error: 'log-err'
}

// 各模块使用的细粒度标识统一归到五个面向使用者的分类：
// 远程连接 / 键鼠控制 / 文件传输 / 节点配置 / 系统。
// 模块内部仍传原标识，展示层只呈现这五类，避免面板出现十几种来源名。
const SCOPE_CN = {
    // 远程连接：建连、信令、屏幕采集、网络地址
    RTC: '远程连接', MESSAGE: '远程连接', NETWORK: '远程连接',
    SCREEN: '远程连接',
    // 键鼠控制：注入器、输入监听
    CONTROL: '键鼠控制', INPUT: '键鼠控制', CURSOR: '键鼠控制',
    // 文件传输：文字与文件的收发通道
    TRANSFER: '文件传输', HTTP: '文件传输',
    // 节点配置：节点增删改、保存路径、本机名称、通讯密钥
    NODE: '节点配置', CONFIG: '节点配置',
    // 系统：程序生命周期与内部设施
    MAIN: '系统', DB: '系统', WINDOW: '系统', TRAY: '系统',
    IPC: '系统', UI: '系统', LOG: '系统'
}

// 详情字段的中文映射，未登记的键保持原名
const KEY_CN = {
    platform: '平台', packaged: '已打包', args: '启动参数', debug: '调试模式',
    path: '路径', nodes: '节点数', traces: '日志数', port: '端口',
    groups: '分组数', count: '数量', msg: '详情', code: '状态码',
    'no-sandbox': '无沙箱', 'disable-gpu': '禁用显卡加速', dbDir: '数据库目录'
}

const MAX_BUFFER = 100
const MAX_DETAIL = 2000

/** 把模块标识映射为中文名，未登记的动态标识原样返回 */
function scopeName(scope) {
    return SCOPE_CN[scope] || String(scope)
}

/** 递归格式化详情值：布尔显示为开/关，空值显示为无，数组与对象逐项中文化 */
function readableValue(value) {
    if (typeof value === 'string') return value
    if (typeof value === 'boolean') return value ? '开' : '关'
    if (value === null || value === undefined) return '无'
    if (Array.isArray(value)) return value.map(readableValue).join('、')
    if (typeof value === 'object') {
        try {
            return Object.entries(value)
                .map(([k, v]) => `${KEY_CN[k] || k}=${readableValue(v)}`)
                .join('，')
        } catch {
            return String(value)
        }
    }
    return String(value)
}

/** 将详情对象拼成中文键值对，用全角逗号连接后作为日志补充信息 */
function readableDetail(obj) {
    return Object.entries(obj)
        .map(([k, v]) => `${KEY_CN[k] || k}=${readableValue(v)}`)
        .join('，')
}

const debugEnabled = process.argv.includes('--debug') || process.env.MWFH_DEBUG === '1'

let mainWindow = null
const pending = []      // 待推送到渲染层的日志缓冲
const pendingDb = []    // 待写入数据库的日志缓冲
let dbReady = false

/** 生成 YYYY-MM-DD HH:mm:ss 格式的本地时间字符串，作为日志时间戳 */
function timestamp() {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 归一化详情：Error 取 message，字符串直接用，对象转中文键值；超长截断到 MAX_DETAIL */
function formatDetail(msg, detail) {
    const head = msg === undefined || msg === null ? '' : String(msg)
    if (detail === undefined || detail === null) return head

    let tail
    if (detail instanceof Error) {
        tail = detail.message
    } else if (typeof detail === 'string') {
        tail = detail
    } else {
        try {
            tail = readableDetail(detail)
        } catch {
            tail = String(detail)
        }
    }
    if (tail.length > MAX_DETAIL) tail = tail.slice(0, MAX_DETAIL) + '…'
    return tail ? (head ? `${head}（${tail}）` : tail) : head
}

/** 最近写入日志的签名集合，用于挡住同一事件经多条路径重复写库 */
const recentSignatures = []
const MAX_RECENT_SIGNATURES = 200

/** 日志签名：同秒、同来源、同正文、同类型即视为同一条，避免重复入库 */
function signature(trace) {
    return `${trace.time}|${trace.target}|${trace.msg}|${trace.type}`
}

/** 是否最近已写过同一条日志 */
function isDuplicate(trace) {
    const sig = signature(trace)
    // 从最近往回查，命中即判重复；窗口限制 200 条，避免全表扫描
    for (let i = recentSignatures.length - 1; i >= 0; i--) {
        if (recentSignatures[i] === sig) return true
    }
    return false
}

/** 记录签名并维持滑窗长度 */
function remember(trace) {
    recentSignatures.push(signature(trace))
    if (recentSignatures.length > MAX_RECENT_SIGNATURES) recentSignatures.shift()
}

/** 把 trace 插入 ctx.db.data.traces 并异步写盘；数据库未就绪时先入缓冲，等待 bindDb 补写。
 *  @returns {boolean} 是否为本条日志的首次写入（重复返回 false） */
function persistDb(trace) {
    if (isDuplicate(trace)) return false
    remember(trace)
    if (!dbReady || !ctx.db || !ctx.db.data) {
        pendingDb.push(trace)
        if (pendingDb.length > MAX_BUFFER) pendingDb.shift()
        return true
    }
    ctx.db.data.traces.unshift(trace)
    ctx.db.write().catch(() => {})
    return true
}

/**
 * 写入一条已构造好的 trace（渲染层日志经 IPC 转交）。
 * 与 write() 共用 persistDb + pushRenderer 单一出口：写库一次、推送一次，
 * 杜绝渲染层与 main 进程各自写库造成的重复条目。
 * @param {{time:string,target:string,msg:string,type:string}} trace
 */
function writeTrace(trace) {
    if (!trace || typeof trace !== 'object') return
    const safe = {
        time: String(trace.time || timestamp()),
        target: String(trace.target || '系统'),
        msg: String(trace.msg || ''),
        type: String(trace.type || 'log-info')
    }
    // 落库失败（重复）连推送一并跳过，避免界面重复刷新
    if (!persistDb(safe)) return
    pushRenderer(safe)
}

/** 记录数据库就绪状态，并把缓冲中的日志补写入库，供 main.js 加载数据库后调用 */
function bindDb() {
    dbReady = true
    while (pendingDb.length) ctx.db.data.traces.unshift(pendingDb.shift())
    if (ctx.db) ctx.db.write().catch(() => {})
}

/** 通过 mainWindow.webContents 向渲染层发送 trace-show；窗口不可用时先入缓冲 */
function pushRenderer(trace) {
    if (!mainWindow || mainWindow.isDestroyed()) {
        pending.push(trace)
        if (pending.length > MAX_BUFFER) pending.shift()
        return
    }
    mainWindow.webContents.send('trace-show', trace)
}

/**
 * 按级别生成 trace 并落库、推送渲染层；debug 级别在非调试模式下直接丢弃。
 * @param {'debug'|'info'|'success'|'warn'|'error'} level 日志级别
 * @param {string} scope 模块标识，如 MAIN / HTTP / RTC
 * @param {string} msg 消息正文
 * @param {*} [detail] 可选详情，Error、字符串或对象
 */
function write(level, scope, msg, detail) {
    const weight = LEVEL_WEIGHT[level] ?? LEVEL_WEIGHT.info
    if (!debugEnabled && weight < LEVEL_WEIGHT.info) return

    // debug 仅供排查，既不落库也不推送界面
    if (weight === LEVEL_WEIGHT.debug) return

    const trace = {
        time: timestamp(),
        target: scopeName(scope),
        msg: formatDetail(msg, detail),
        type: LEVEL_TYPE[level]
    }

    persistDb(trace)
    pushRenderer(trace)
}

/** 保存主窗口引用并补发缓冲日志，供窗口创建后由 main.js 调用 */
function bindWindow(win) {
    mainWindow = win
    while (pending.length) pushRenderer(pending.shift())
}

/** 清除主窗口引用，使后续日志进入推送缓冲，由 main.js 在退出流程中调用 */
function unbindWindow() {
    mainWindow = null
}

module.exports = {
    debug: (scope, msg, detail) => write('debug', scope, msg, detail),
    info: (scope, msg, detail) => write('info', scope, msg, detail),
    success: (scope, msg, detail) => write('success', scope, msg, detail),
    warn: (scope, msg, detail) => write('warn', scope, msg, detail),
    error: (scope, msg, detail) => write('error', scope, msg, detail),
    writeTrace,
    bindDb,
    bindWindow,
    unbindWindow,
    isDebugEnabled: () => debugEnabled
}
