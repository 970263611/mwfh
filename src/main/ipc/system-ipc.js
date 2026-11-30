'use strict'

/** 窗口控制与键鼠注入 IPC：转发窗口命令，驱动 input 与 cursor 模块管理注入器与光标状态 */

const {ipcMain} = require('electron')

const logger = require('../../core/logger')
const input = require('../../control/input')
const cursor = require('../../control/cursor')
const windows = require('../window-manager')

function register() {
    ipcMain.on('maximize', () => windows.maximize())
    ipcMain.on('unmaximize', () => windows.unmaximize())

    // 收到连接请求即预热注入器，确保首帧键鼠事件可被处理
    ipcMain.on('prepareInput', () => {
        try {
            input.start()
        } catch (err) {
            logger.error('CONTROL', '键鼠控制准备失败，首次操作可能无响应', err)
        }
    })

    // 进入被控模式：最小化窗口、启动动态光标显隐、启动键鼠注入；光标逻辑独立执行。
    ipcMain.on('minimize', () => {
        windows.minimize()
        if (!cursor.startAutoHide()) {
            const err = cursor.getError()
            logger.warn('CONTROL', '光标自动隐藏未启用', err || '未知原因')
        }
        try {
            input.start()
        } catch (err) {
            logger.error('CONTROL', '键鼠控制启动失败', err)
        }
        logger.success('CONTROL', '已开启键鼠控制')
    })

    // 退出被控模式：恢复窗口、停止动态显隐并恢复光标、销毁注入器
    ipcMain.on('restore', () => {
        windows.restore()
        if (!cursor.stopAutoHide()) {
            const err = cursor.getError()
            logger.warn('CONTROL', '光标恢复失败，请手动移动鼠标', err || '未知原因')
        }
        try {
            input.destroy()
        } catch (err) {
            logger.error('CONTROL', '停止键鼠控制时出错', err)
        }
        logger.success('CONTROL', '已关闭键鼠控制')
    })

    // 断开连接时销毁注入器并释放按键，防止按键处于按下状态
    ipcMain.on('stopInput', () => {
        clearTimeout(clickReshowTimer)
        clickReshowTimer = null
        try {
            input.destroy()
        } catch (err) {
            logger.error('CONTROL', '停止键鼠控制时出错', err)
        }
        // 断开时同时检查并恢复光标状态，不依赖 restore 事件
        if (cursor.isAutoHiding() || cursor.isHidden()) {
            if (!cursor.stopAutoHide()) {
                logger.warn('CONTROL', '光标恢复失败，请手动移动鼠标', cursor.getError() || '未知原因')
            }
        }
    })

    // 点击会让 macOS WindowServer 把光标交给被点窗口并在稍后自动显示；
    // 同步重隐发生在点击处理之前，会被这次自动 Show 抵消。延迟再重隐一次覆盖它。
    const CLICK_RESHOW_MS = 60
    let clickReshowTimer = null

    ipcMain.on('monitorInput', (event, payload) => {
        try {
            const evt = JSON.parse(payload)
            // 事件播放完成后重隐一次光标，避免逐事件重复隐藏造成计数累积。
            input.playInput(evt)
            // 注入鼠标事件会触发系统显示光标，此处立即重隐；本地物理移动由 autoTimer 下一轮显示。
            cursor.forceHide()
            // 记录本次注入时刻并开启 600ms 抑制窗口，使后续空闲时间能区分注入操作与本地物理操作。
            cursor.markInjectedAt()
            // 按下/抬起之后系统才处理点击并显示光标；在主进程事件循环空档再重隐一次。
            // 只在被控动态显隐期间重隐，本地接管时 autoTimer 的 show() 不会被覆盖。
            if (process.platform === 'darwin' && (evt.t === 'down' || evt.t === 'up') &&
                cursor.isAutoHiding()) {
                clearTimeout(clickReshowTimer)
                clickReshowTimer = setTimeout(() => {
                    clickReshowTimer = null
                    if (cursor.isAutoHiding()) {
                        // 点击坐标可能落在 Dock；系统处理完该事件后把物理光标拉回工作区，
                        // 否则 WindowServer 接管光标，后续所有重隐调用都会失效。
                        input.parkCursor()
                        cursor.forceHide()
                        cursor.markInjectedAt()
                    }
                }, CLICK_RESHOW_MS)
            }
        } catch (err) {
            // 非法事件载荷直接跳过，不影响后续输入
        }
    })
}

module.exports = {register}
