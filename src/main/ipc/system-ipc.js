'use strict'

/** 窗口控制与键鼠注入 IPC：转发窗口命令，管理注入器与无光标采集 */

const {ipcMain} = require('electron')

const ctx = require('../../core/context')
const logger = require('../../core/logger')
const input = require('../../control/input')
const nativeCapture = require('../../control/native-capture')
const windows = require('../window-manager')

function register() {
    // 无光标采集：把屏幕帧通过 IPC 推给渲染进程绘制。
    nativeCapture.setFrameSink((frame) => {
        const win = ctx.win
        if (win && !win.isDestroyed()) {
            // Buffer 经 IPC 直传，避免 base64 膨胀
            win.webContents.send('native-frame', frame)
        }
    })
    // 采集健康通知：连续全黑帧（云桌面/虚拟显卡挡住 GDI 抓屏）推给渲染层回退系统采集
    nativeCapture.setHealthSink((kind) => {
        const win = ctx.win
        const alive = win && !win.isDestroyed()
        logger.info('SCREEN', `[VIDEO-DEBUG 2026-12-03-1404] 健康通知转发渲染层：${kind}，窗口可用=${!!alive}`)
        if (alive) {
            win.webContents.send('native-capture-health', kind)
        }
    })
    ipcMain.handle('native-capture-start', async () => {
        const ok = await nativeCapture.start()
        logger.info('SCREEN', `[VIDEO-DEBUG 2026-12-03-1404] native-capture-start 结果=${ok}`)
        return ok
    })
    ipcMain.handle('native-capture-stop', () => {
        logger.info('SCREEN', '[VIDEO-DEBUG 2026-12-03-1404] native-capture-stop 调用')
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

    // 进入被控模式：最小化窗口、启动键鼠注入。
    ipcMain.on('minimize', () => {
        windows.minimize()
        try {
            input.start()
        } catch (err) {
            logger.error('CONTROL', '键鼠控制启动失败', err)
        }
        logger.success('CONTROL', '已开启键鼠控制')
    })

    // 退出被控模式：恢复窗口、销毁注入器
    ipcMain.on('restore', () => {
        windows.restore()
        try {
            input.destroy()
        } catch (err) {
            logger.error('CONTROL', '停止键鼠控制时出错', err)
        }
        logger.success('CONTROL', '已关闭键鼠控制')
    })

    // 断开连接时销毁注入器并释放按键
    ipcMain.on('stopInput', () => {
        try {
            input.destroy()
        } catch (err) {
            logger.error('CONTROL', '停止键鼠控制时出错', err)
        }
    })

    ipcMain.on('monitorInput', (event, payload) => {
        try {
            input.playInput(JSON.parse(payload))
        } catch (err) {
            // 非法事件载荷直接跳过
        }
    })

    // 被控会话留痕：读取注入器统计（销毁后返回最后一次会话的快照）
    ipcMain.handle('get-input-summary', () => input.sessionSummary())
}

module.exports = {register}
