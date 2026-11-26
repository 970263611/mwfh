'use strict'

/**
 * 消息模块入口
 *
 * 原单文件承担的节点管理、传输、配置、RTC、窗口控制已拆到 ipc/ 目录。
 * 这里只做上下文注入与处理器装配。
 */

const ctx = require('./context')
const logger = require('./logger')
const ip = require('./ip')
const ipc = require('./ipc')

function start() {
    // 返回 Promise，get-public-ipv6 的 invoke 会等待其解析
    ctx.ipv6 = ip.getPublicIPv6()
    ipc.register()
    logger.info('MESSAGE', '消息模块已启动')
}

module.exports = {start}
