'use strict'

/**
 * 窗口与托盘管理：负责窗口创建、托盘菜单、Dock 图标、屏幕共享处理器与激活逻辑。
 * 窗口引用写入 ctx.win 供各 IPC 模块与 logger 使用，光标同步交由 ctx.cursor.resync 处理。
 * 由 main.js 在启动与退出流程中调用。
 */

const fs = require('node:fs')
const path = require('node:path')
const {
    app,
    BrowserWindow,
    Tray,
    Menu,
    nativeImage,
    desktopCapturer,
    session
} = require('electron')

const ctx = require('../core/context')
const logger = require('../core/logger')

let tray = null  // 模块级持有托盘实例，防止被回收导致托盘消失

/**
 * 按用途返回对应尺寸的应用图标，找不到目标尺寸时回退到 256 像素图标。
 * macOS 托盘小图标按 @2x 声明缩放，其他平台按原始路径加载。
 * @param {'small'|'normal'|'large'} type 用途：托盘 / 窗口 / Dock
 * @returns {nativeImage} 可用于窗口、托盘或 Dock 的图标
 */
function getIcon(type = 'normal') {
    const sizes = {small: 32, normal: 256, large: 512}
    const size = sizes[type] ?? sizes.normal
    const ext = process.platform === 'win32' ? 'ico' : 'png'
    const iconsDir = path.join(__dirname, '../../icons')

    let iconPath = path.join(iconsDir, `icon-${size}.${ext}`)
    if (!fs.existsSync(iconPath)) {
        iconPath = path.join(iconsDir, `icon-${sizes.normal}.${ext}`)
    }

    // macOS 托盘图标以 32 像素图按 @2x 加载，匹配 16 逻辑点的菜单栏标准；其他平台按原尺寸加载。
    if (process.platform === 'darwin' && type === 'small') {
        return nativeImage.createFromBuffer(fs.readFileSync(iconPath), {scaleFactor: 2})
    }
    return nativeImage.createFromPath(iconPath)
}

/** 创建无菜单栏主窗口，加载 index.html，并把 close 事件转为隐藏到托盘 */
function createWindow() {
    Menu.setApplicationMenu(null)

    const win = new BrowserWindow({
        width: 800,
        height: 600,
        autoHideMenuBar: true,
        icon: getIcon('normal'),
        webPreferences: {
            devTools: true,
            contextIsolation: true,
            nodeIntegration: false,
            desktopCapturer: true,
            preload: path.join(__dirname, '../renderer/preload.js')
        }
    })

    win.loadFile(path.join(__dirname, '../../index.html'))

    win.webContents.once('did-finish-load', () => {
        if (!app.isPackaged) win.webContents.openDevTools({mode: 'detach'})
    })

    // 关闭按钮仅隐藏窗口；ctx.quitting 为真时才放行，由 main.js 的 before-quit 设置
    win.on('close', (e) => {
        if (ctx.quitting) return
        e.preventDefault()
        win.hide()
    })

    win.focus()
    return win
}

/** 创建系统托盘及显示窗口、退出程序菜单，点击托盘时切换窗口并同步光标显隐 */
function createTray() {
    if (tray) return tray

    tray = new Tray(getIcon('small'))
    const menu = Menu.buildFromTemplate([
        {
            label: '显示窗口',
            click: () => showWindow()
        },
        {
            label: '退出程序',
            click: () => {
                ctx.quitting = true
                if (ctx.win && !ctx.win.isDestroyed()) ctx.win.destroy()
                app.quit()
            }
        }
    ])

    tray.on('click', () => {
        toggleWindow()
        // 系统级点击会让目标应用改写光标图像，切换窗口后调用 resync 重设透明，保持被控态。
        if (ctx.cursor && typeof ctx.cursor.resync === 'function') ctx.cursor.resync()
    })
    tray.on('right-click', () => tray.popUpContextMenu(menu))
    return tray
}

/** 显示并聚焦主窗口；窗口已销毁时重建并重新绑定日志出口 */
function showWindow() {
    if (!ctx.win || ctx.win.isDestroyed()) {
        ctx.win = createWindow()
        // 重建窗口后重新绑定 logger，使后续日志继续推送到新窗口的追踪面板。
        logger.bindWindow(ctx.win)
        return ctx.win
    }
    ctx.win.show()
    ctx.win.focus()
    return ctx.win
}

/** 在主窗口可见时隐藏、不可见时显示，供托盘点击调用 */
function toggleWindow() {
    if (!ctx.win || ctx.win.isDestroyed()) return showWindow()
    if (ctx.win.isVisible()) ctx.win.hide()
    else showWindow()
}

/** 在 macOS 上把大尺寸图标设置为 Dock 图标，其他平台跳过 */
function setDockIcon() {
    if (process.platform === 'darwin' && app.dock) {
        app.dock.setIcon(getIcon('large'))
    }
}

/**
 * 为默认会话安装屏幕共享请求处理器：自动选用第一块屏幕源，不弹出系统选择器。
 * 无可用屏幕源或捕获失败时回调 null 终止请求，由 main.js 启动时调用。
 */
function setupDisplayMediaHandler() {
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
        desktopCapturer.getSources({types: ['screen']})
            .then(sources => {
                if (!Array.isArray(sources) || sources.length === 0) {
                    logger.error('SCREEN', '没有可共享的屏幕，本次观看已取消')
                    callback(null)
                    return
                }
                // 仅提供 video 源，不传递音频回路
                callback({video: sources[0]})
            })
            .catch(err => {
                logger.error('SCREEN', '获取屏幕画面失败', err)
                callback(null)
            })
    }, {useSystemPicker: false})
}

/** 处理 Electron activate 事件：无窗口时重建并绑定日志，有窗口时显示并同步光标 */
function activate() {
    if (BrowserWindow.getAllWindows().length === 0) {
        ctx.win = createWindow()
        logger.bindWindow(ctx.win)
    } else {
        showWindow()
    }
    // Dock 激活会让目标应用改写光标图像，重设透明以保持被控状态
    if (ctx.cursor && typeof ctx.cursor.resync === 'function') ctx.cursor.resync()
}

/** 窗口尺寸控制：macOS 走全屏接口，其他平台走最大化接口 */
function maximize() {
    if (!ctx.win || ctx.win.isDestroyed()) return
    if (process.platform === 'darwin') ctx.win.setFullScreen(true)
    else ctx.win.maximize()
}

function unmaximize() {
    if (!ctx.win || ctx.win.isDestroyed()) return
    if (process.platform === 'darwin') ctx.win.setFullScreen(false)
    else ctx.win.unmaximize()
}

function minimize() {
    if (ctx.win && !ctx.win.isDestroyed()) ctx.win.minimize()
}

function restore() {
    if (ctx.win && !ctx.win.isDestroyed()) ctx.win.restore()
}

module.exports = {
    createWindow,
    createTray,
    showWindow,
    toggleWindow,
    maximize,
    unmaximize,
    minimize,
    restore,
    setDockIcon,
    setupDisplayMediaHandler,
    activate
}
