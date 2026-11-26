'use strict'

/**
 * IPC 注册中心
 * 每类处理器独立实现 register()，这里只负责装配，业务模块之间互不引用。
 */

const logger = require('../logger')

const modules = [
    require('./node-ipc'),
    require('./config-ipc'),
    require('./transfer-ipc'),
    require('./rtc-ipc'),
    require('./system-ipc')
]

function register() {
    for (const module of modules) module.register()
    logger.info('IPC', '消息处理器已注册', {groups: modules.length})
}

module.exports = {register}
