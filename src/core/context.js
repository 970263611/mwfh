'use strict'

/**
 * 应用共享上下文：各模块 require 同一实例，按职责注入所需字段，彼此不直接持有引用。
 * main.js 注入 app / args / cursor，数据库加载完成后注入 db，窗口创建后注入 win，
 * message.js 启动时注入 ipv6，退出流程置位 quitting。
 * 字段约定：
 *   app      Electron App 对象
 *   win      主窗口，创建后注入
 *   db       lowdb 实例，异步读取完成后注入
 *   args     命令行参数对象
 *   ipv6     公网 IPv6 地址或 null
 *   quitting 是否处于退出流程，供窗口 close 事件判断
 *   cursor   透明光标模块，托盘与 Dock 点击后调用其 resync 重设透明
 */

module.exports = {
    app: null,
    win: null,
    db: null,
    args: {},
    ipv6: null,
    quitting: false,
    cursor: null
}
