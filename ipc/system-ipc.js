'use strict'

/** 窗口控制与键鼠注入 IPC */

const {ipcMain} = require('electron')

const logger = require('../logger')
const nut = require('../nut')
const cursor = require('../cursor')
const windows = require('../window-manager')

function register() {
    ipcMain.on('maximize', () => windows.maximize())
    ipcMain.on('unmaximize', () => windows.unmaximize())

    // 进入被控模式：最小化窗口、启动键鼠注入、隐藏本机光标
    ipcMain.on('minimize', () => {
        windows.minimize()
        nut.start()
        if (!cursor.hide()) {
            const err = cursor.getError()
            logger.warn('CONTROL', '光标隐藏失败', err || '未知原因')
        }
        logger.success('CONTROL', '已开启键鼠控制')
    })

    // 退出被控模式：恢复窗口、停止键鼠注入、恢复光标
    ipcMain.on('restore', async () => {
        windows.restore()
        await nut.destroy()
        if (!cursor.show()) {
            const err = cursor.getError()
            logger.warn('CONTROL', '光标恢复失败', err || '未知原因')
        }
        logger.success('CONTROL', '已关闭键鼠控制')
    })

    ipcMain.on('monitorInput', async (event, payload) => {
        try {
            await nut.playInput(JSON.parse(payload))
        } catch (err) {
            logger.debug('CONTROL', '输入事件处理失败', err)
        }
    })
}

module.exports = {register}
