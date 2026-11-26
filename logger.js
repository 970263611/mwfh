'use strict'

/**
 * 主进程统一日志模块
 *
 * 设计目标：
 *   1. 单一出口：所有主进程日志走这里，终端与界面追踪面板同步输出
 *   2. 分级：debug < info < success < warn < error，debug 需 --debug 或 MWFH_DEBUG=1 开启
 *   3. 稳定格式：[YYYY-MM-DD HH:mm:ss] [LEVEL] [SCOPE] message
 *   4. 兼容既有 IPC 契约：推送到渲染层的 trace 仍为 {time, target, msg, type}
 *
 * 窗口尚未创建时日志进入内存缓冲，bindWindow() 后按序补发，避免启动期日志丢失。
 */

const LEVEL_WEIGHT = {debug: 10, info: 20, success: 25, warn: 30, error: 40}
const LEVEL_TYPE = {
    debug: 'log-info',
    info: 'log-info',
    success: 'log-succ',
    warn: 'log-warn',
    error: 'log-err'
}

// 控制台展示用中文：级别两字对齐，模块用【】包裹
const LEVEL_CN = {debug: '调试', info: '信息', success: '成功', warn: '警告', error: '错误'}
const SCOPE_CN = {
    MAIN: '主程序', DB: '数据库', WINDOW: '窗口', TRAY: '托盘',
    SCREEN: '屏幕共享', IPC: '消息总线', MESSAGE: '消息模块',
    HTTP: '传输服务', NODE: '节点', CONFIG: '配置',
    TRANSFER: '文件传输', RTC: '远程连接', CONTROL: '键鼠控制',
    INPUT: '输入注入', NETWORK: '网络', CURSOR: '光标', UI: '界面'
}
// 详情字段中文化，未知字段原样输出
const KEY_CN = {
    platform: '平台', packaged: '已打包', args: '启动参数', debug: '调试模式',
    path: '路径', nodes: '节点数', traces: '日志数', port: '端口',
    groups: '分组数', count: '数量', msg: '详情', code: '状态码',
    'no-sandbox': '无沙箱', 'disable-gpu': '禁用显卡加速', dbDir: '数据库目录'
}

const MAX_BUFFER = 100
const MAX_DETAIL = 2000

/** 模块标识中文化，动态节点名等未登记值原样保留 */
function scopeName(scope) {
    return SCOPE_CN[scope] || String(scope)
}

/** 详情值递归中文化：布尔转开关，嵌套对象转中文键值 */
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

/** 对象详情转成中文键值对，用全角逗号分隔，避免直接甩 JSON 给用户 */
function readableDetail(obj) {
    return Object.entries(obj)
        .map(([k, v]) => `${KEY_CN[k] || k}=${readableValue(v)}`)
        .join('，')
}

const debugEnabled = process.argv.includes('--debug') || process.env.MWFH_DEBUG === '1'

let mainWindow = null
const pending = []

/** 本地时间，固定 24 小时制，便于按字符串排序 */
function timestamp() {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 详情归一化：Error 取 message，字符串直接拼，对象安全序列化并截断 */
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

/**
 * 终端输出已停用：日志只写入页面追踪面板。
 * 保留空函数以维持调用点稳定，后续若需临时排查可在此处恢复输出。
 */
function printConsole() {}

/** 推送到渲染进程追踪面板；窗口未就绪时缓冲 */
function pushRenderer(trace) {
    if (!mainWindow || mainWindow.isDestroyed()) {
        pending.push(trace)
        if (pending.length > MAX_BUFFER) pending.shift()
        return
    }
    mainWindow.webContents.send('trace-show', trace)
}

/**
 * 写一条日志
 * @param {'debug'|'info'|'success'|'warn'|'error'} level
 * @param {string} scope 模块标识，如 MAIN / HTTP / RTC
 * @param {string} msg 消息正文
 * @param {*} [detail] 可选详情
 */
function write(level, scope, msg, detail) {
    const weight = LEVEL_WEIGHT[level] ?? LEVEL_WEIGHT.info
    if (!debugEnabled && weight < LEVEL_WEIGHT.info) return

    const text = formatDetail(msg, detail)
    printConsole(level, scope, text)

    // debug 只进终端，不写追踪面板，避免高频事件刷爆界面与数据库
    if (weight === LEVEL_WEIGHT.debug) return

    pushRenderer({
        time: timestamp(),
        target: scopeName(scope),
        msg: text,
        type: LEVEL_TYPE[level]
    })
}

/** 绑定主窗口并补发启动期缓冲日志 */
function bindWindow(win) {
    mainWindow = win
    while (pending.length) pushRenderer(pending.shift())
}

/** 解绑窗口（退出前调用），之后日志重新进入缓冲 */
function unbindWindow() {
    mainWindow = null
}

/** 显式指定旧 type 值的兼容入口，用于与既有 UI 语义对齐 */
function trace(scope, msg, type = 'log-info') {
    const level = Object.keys(LEVEL_TYPE).find(k => LEVEL_TYPE[k] === type) || 'info'
    write(level, scope, msg)
}

module.exports = {
    debug: (scope, msg, detail) => write('debug', scope, msg, detail),
    info: (scope, msg, detail) => write('info', scope, msg, detail),
    success: (scope, msg, detail) => write('success', scope, msg, detail),
    warn: (scope, msg, detail) => write('warn', scope, msg, detail),
    error: (scope, msg, detail) => write('error', scope, msg, detail),
    trace,
    bindWindow,
    unbindWindow,
    isDebugEnabled: () => debugEnabled
}
