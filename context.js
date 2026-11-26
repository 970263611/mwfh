'use strict'

/**
 * 应用共享上下文
 *
 * 替代散落在 main.js / message.js / http.js 的模块级全局变量。
 * 所有模块 require 同一个对象实例，按职责注入字段，避免相互持有引用。
 *
 * 字段约定：
 *   app      Electron App 对象
 *   win      主窗口，窗口创建后注入
 *   db       lowdb 实例，异步读取完成后注入
 *   args     命令行参数对象
 *   ipv6     公网 IPv6 地址或 null
 *   quitting 是否处于退出流程（用于窗口 close 拦截判断）
 */

module.exports = {
    app: null,
    win: null,
    db: null,
    args: {},
    ipv6: null,
    quitting: false
}
