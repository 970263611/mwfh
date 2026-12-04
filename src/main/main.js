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
const power = require('./ipc/power-ipc')
const configIpc = require('./ipc/config-ipc')
const dropTarget = require('./win-drop-target')
const secureBridge = require('../win/secure-input-bridge')

ctx.app = app
ctx.args = parseAppArgs()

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

        // 按持久化开关恢复：校正登录项注册路径、恢复屏幕常亮电源请求
        power.restoreOnStart()

        // Windows 提权后 Explorer 的拖放消息被 UIPI 拦截，启动原生透明接收窗口。
        // 文件路径统一经 native-file-drop 推给页面，点击透明窗口复用文件选择对话框。
        if (process.platform === 'win32') {
            // 登录/锁屏是 Winlogon 安全桌面，管理员进程的注入到不了那里；
            // 拉起 SYSTEM helper 转发键鼠，失败时自动回退本进程注入。
            // 不 await：helper 拉起失败不应阻塞应用启动。
            secureBridge.start()

            const sendFiles = (paths) => {
                const current = ctx.win
                if (paths && paths.length && current && !current.isDestroyed()) {
                    current.webContents.send('native-file-drop', paths)
                }
            }
            dropTarget.start({
                onFiles: sendFiles,
                onOpenDialog: async () => {
                    try { sendFiles(await configIpc.chooseFiles()) } catch (err) {
                        logger.error('DROP', '选择文件失败', err)
                    }
                }
            })
        }
    } catch (err) {
        logger.error('MAIN', '程序启动失败，请查看日志排查', err)
    }
})

// 退出流程：放行窗口关闭，并释放屏幕常亮电源请求
app.on('before-quit', () => {
    ctx.quitting = true
    power.stopKeepAwake()
    dropTarget.stop()
    secureBridge.stop()
    logger.unbindWindow()
})

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
})

app.on('activate', () => windows.activate())
