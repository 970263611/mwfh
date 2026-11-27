'use strict'

/** 窗口控制与键鼠注入 IPC */

const {ipcMain} = require('electron')

const logger = require('../logger')
const input = require('../input')
const cursor = require('../cursor')
const windows = require('../window-manager')

function register() {
    ipcMain.on('maximize', () => windows.maximize())
    ipcMain.on('unmaximize', () => windows.unmaximize())

    // 收到对方连接请求即预热注入器，避免首帧键鼠事件丢失
    ipcMain.on('prepareInput', () => {
        try {
            input.start()
        } catch (err) {
            logger.error('CONTROL', '键鼠注入预热失败', err)
        }
    })

    // 进入被控模式：最小化窗口、启动"本地静止隐藏/移动显示"的动态光标、
    // 确保键鼠注入已启动。光标逻辑前置且独立，避免注入异常阻断。
    ipcMain.on('minimize', () => {
        windows.minimize()
        if (!cursor.startAutoHide()) {
            const err = cursor.getError()
            logger.warn('CONTROL', '光标动态显隐启动失败', err || '未知原因')
        } else {
            logger.info('CONTROL', '已启用本地静止隐藏/移动显示光标')
        }
        try {
            input.start()
        } catch (err) {
            logger.error('CONTROL', '键鼠注入启动失败', err)
        }
        logger.success('CONTROL', '已开启键鼠控制')
    })

    // 退出被控模式：恢复窗口、停止动态显隐并恢复光标、停止键鼠注入
    ipcMain.on('restore', () => {
        windows.restore()
        if (!cursor.stopAutoHide()) {
            const err = cursor.getError()
            logger.warn('CONTROL', '光标恢复失败', err || '未知原因')
        } else {
            logger.info('CONTROL', '本机光标已恢复')
        }
        try {
            input.destroy()
        } catch (err) {
            logger.error('CONTROL', '键鼠注入停止失败', err)
        }
        logger.success('CONTROL', '已关闭键鼠控制')
    })

    // 断开被控连接时停止注入器并释放所有按键，避免按键卡死
    ipcMain.on('stopInput', () => {
        try {
            input.destroy()
        } catch (err) {
            logger.error('CONTROL', '键鼠注入停止失败', err)
        }
        // 兜底：断开即退出动态显隐并恢复光标，不依赖 restore 的异步回调
        if (cursor.isAutoHiding() || cursor.isHidden()) {
            if (!cursor.stopAutoHide()) {
                logger.warn('CONTROL', '光标恢复失败', cursor.getError() || '未知原因')
            }
        }
    })

    ipcMain.on('monitorInput', (event, payload) => {
        try {
            const evt = JSON.parse(payload)
            // 远端注入按键/点击会刷新系统"最后输入时间"，先记基准让动态显隐
            // 把这 600ms 内的时间戳变化视为注入而非本地活动，避免光标冒出来。
            cursor.noteInjectedInput()
            input.playInput(evt)
            // macOS 的 CGEventPost(HID) 注入鼠标事件后会把光标自动显示出来。
            // 只在注入前隐藏会立刻被系统覆盖 —— 表现为"隐藏只生效一小会"，
            // 之后整个控制期指针一直可见。注入完成后立刻重隐，连续注入期间
            // 始终看不到本机指针；本地物理动鼠标由 autoTimer 下一轮 show() 接管。
            cursor.forceHide()
            // 事件已播放，此刻系统"最后输入时间"才反映本次注入。反推真实时刻
            // 作为基准，让后续 idleMs 能被正确识别为注入而非本地物理操作。
            cursor.markInjectedAt()
        } catch (err) {
            logger.debug('CONTROL', '输入事件处理失败', err)
        }
    })
}

module.exports = {register}
