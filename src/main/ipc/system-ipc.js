'use strict'

/** 窗口控制与键鼠注入 IPC：转发窗口命令，驱动 input 与 cursor 模块管理注入器与光标状态 */

const {ipcMain} = require('electron')

const ctx = require('../../core/context')
const logger = require('../../core/logger')
const input = require('../../control/input')
const cursor = require('../../control/cursor')
const nativeCapture = require('../../control/native-capture')
const windows = require('../window-manager')

function register() {
    // macOS 原生无光标采集：helper 的 JPEG 帧通过 IPC 推给渲染进程绘制。
    // 帧 sink 只注册一次，渲染进程收到 native-frame 后画到 canvas 生成视频轨。
    nativeCapture.setFrameSink((frame) => {
        const win = ctx.win
        if (win && !win.isDestroyed()) {
            // Buffer 经 Electron structured clone 零拷贝传输，避免 base64 膨胀 33%
            win.webContents.send('native-frame', frame)
        }
    })
    ipcMain.handle('native-capture-start', async () => {
        const ok = await nativeCapture.start()
        return ok
    })
    ipcMain.handle('native-capture-stop', () => {
        nativeCapture.stop()
        return true
    })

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

    // 远端输入播放后重新隐藏光标（目标应用可能把光标"复活"），
    // 并登记本次注入时刻供显隐逻辑区分"远端注入"与"本地物理接管"。
    ipcMain.on('monitorInput', (event, payload) => {
        try {
            const evt = JSON.parse(payload)
            // 注入前先检测本地物理接管：系统最后输入晚于最近注入基准说明用户刚动过鼠标。
            // 必须早于 playInput，否则本次注入会刷新时间戳、把本地输入证据覆盖掉。
            cursor.checkLocalTakeover()
            input.playInput(evt)
            cursor.forceHide()
            cursor.markInjectedAt()
        } catch (err) {
            // 非法事件载荷直接跳过，不影响后续输入
        }
    })
}

module.exports = {register}
