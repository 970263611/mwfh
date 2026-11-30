'use strict'

/**
 * 消息模块入口：启动时取得公网 IPv6 写入上下文，并装配全部 IPC 处理器。
 * 具体处理器由 ipc/ 目录的各模块实现，节点、传输、配置、RTC、窗口控制各司其职。
 * 由 main.js 在窗口与数据库就绪后调用。
 */

const ctx = require('../core/context')
const ip = require('../core/ip')
const ipc = require('./ipc')

function start() {
    // 保存 Promise，get-public-ipv6 的 invoke 会等待其解析结果
    ctx.ipv6 = ip.getPublicIPv6()
    ipc.register()
}

module.exports = {start}
