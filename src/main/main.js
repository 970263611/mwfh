'use strict'

/**
 * 应用入口：设置全局上下文、编排启动顺序、处理 Electron 生命周期事件。
 * 启动时依次调用 db.start、window-manager.createWindow、message.start、http.start，
 * 并把数据库与窗口交给 logger 绑定。
 * 各职责由以下模块承担：
 *   args.js            参数解析
 *   db.js              数据持久化
 *   window-manager.js  窗口 / 托盘 / 屏幕捕获
 *   message.js         IPC 注册中心
 *   http.js            HTTP 信令与文件传输
 *   cursor.js          跨平台光标显隐
 */

// 关闭 Electron 内置弃用提示，保持主进程控制台输出整洁
process.noDeprecation = true

const {app} = require('electron')

// 被控时窗口最小化，Chromium 会把隐藏窗口的定时器节流到 1 秒以上，
// 使渲染层的心跳检测（200ms 轮询 / 2 秒超时）严重滞后，对方断开后本机感知不到。
// 这三个开关让隐藏窗口的定时器与页面保持活跃，保证断开能及时感知。
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')

const ctx = require('../core/context')
const logger = require('../core/logger')
const {parseAppArgs} = require('../core/args')
const dbManager = require('../core/db')
const windows = require('./window-manager')
const message = require('./message')
const http = require('./http')
const cursor = require('../control/cursor')

ctx.app = app
ctx.args = parseAppArgs()
ctx.cursor = cursor

app.whenReady().then(async () => {
    try {
        // 先完成数据库读取，再创建窗口并开放 IPC 与网络服务
        ctx.db = await dbManager.start(ctx.args)
        logger.bindDb()

        const win = windows.createWindow()
        ctx.win = win
        logger.bindWindow(win)

        windows.createTray()
        windows.setupDisplayMediaHandler()
        windows.setDockIcon()

        message.start()
        http.start()
    } catch (err) {
        logger.error('MAIN', '程序启动失败，请查看日志排查', err)
    }
})

// 退出流程：放行窗口关闭、停止光标自动隐藏并恢复光标可见性
app.on('before-quit', () => {
    ctx.quitting = true
    cursor.stopAutoHide()
    if (cursor.isHidden()) cursor.show()
    logger.unbindWindow()
})

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => windows.activate())
