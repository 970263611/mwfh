'use strict'

/**
 * IPC 注册中心：遍历各处理器模块并调用其 register()，装配全部 ipcMain 监听器。
 * 由 message.js 的 start() 调用，各业务模块之间互不引用。
 */

const modules = [
    require('./node-ipc'),
    require('./config-ipc'),
    require('./transfer-ipc'),
    require('./rtc-ipc'),
    require('./system-ipc'),
    require('./power-ipc')
]

function register() {
    for (const module of modules) module.register()
}

module.exports = {register}
