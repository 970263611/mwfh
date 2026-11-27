'use strict'

/**
 * 应用入口
 *
 * 只负责启动编排与生命周期事件，具体职责分布在：
 *   args.js            参数解析
 *   db.js              数据持久化
 *   window-manager.js  窗口 / 托盘 / 屏幕捕获
 *   message.js         IPC 注册中心
 *   http.js            HTTP 信令与文件传输
 *   cursor.js          跨平台光标显隐
 */

// 屏蔽 Electron 内置的 punycode 弃用英文提示，保持控制台输出整洁
process.noDeprecation = true

const {app} = require('electron')

const ctx = require('./context')
const logger = require('./logger')
const {parseAppArgs} = require('./args')
const dbManager = require('./db')
const windows = require('./window-manager')
const message = require('./message')
const http = require('./http')
const cursor = require('./cursor')

ctx.app = app
ctx.args = parseAppArgs()
logger.info('MAIN', '程序启动', {
    platform: process.platform,
    packaged: app.isPackaged,
    args: ctx.args,
    debug: logger.isDebugEnabled()
})

app.whenReady().then(async () => {
    try {
        // 数据库必须先读完，再开放 IPC 与网络服务
        ctx.db = await dbManager.start(ctx.args)
        logger.bindDb()
        logger.info('MAIN', '数据库加载完成')

        const win = windows.createWindow()
        ctx.win = win
        logger.bindWindow(win)

        windows.createTray()
        windows.setupDisplayMediaHandler()
        windows.setDockIcon()

        message.start()
        http.start()

        logger.success('MAIN', '全部服务已就绪')
    } catch (err) {
        logger.error('MAIN', '程序启动失败', err)
    }
})

// 真正退出时放行窗口关闭，并兜底恢复可能被隐藏的光标
app.on('before-quit', () => {
    ctx.quitting = true
    cursor.stopAutoHide()
    if (cursor.isHidden()) cursor.show()
    logger.info('MAIN', '程序退出')
    logger.unbindWindow()
})

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => windows.activate())
