'use strict'

/**
 * 窗口与托盘管理
 *
 * 集中处理窗口创建、托盘菜单、Dock 图标、屏幕共享处理器与激活逻辑。
 * 通过 context 共享窗口引用，不直接依赖业务模块，便于单独替换 UI 形态。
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

const ctx = require('./context')
const logger = require('./logger')

let tray = null  // 保持引用，避免被 GC 回收后托盘消失

/**
 * 获取应用图标
 * @param {'small'|'normal'|'large'} type 用途：托盘 / 窗口 / Dock
 * @returns {nativeImage}
 */
function getIcon(type = 'normal') {
    const sizes = {small: 32, normal: 256, large: 512}
    const size = sizes[type] ?? sizes.normal
    const ext = process.platform === 'win32' ? 'ico' : 'png'
    const iconsDir = path.join(__dirname, 'icons')

    let iconPath = path.join(iconsDir, `icon-${size}.${ext}`)
    if (!fs.existsSync(iconPath)) {
        iconPath = path.join(iconsDir, `icon-${sizes.normal}.${ext}`)
    }

    // macOS 菜单栏标准图标为 16 逻辑点；32x32 图需声明 @2x，否则按 1x 渲染成 32 点，视觉偏大一倍。
    // Windows / Linux 托盘沿用 32 物理像素，保持原样。
    if (process.platform === 'darwin' && type === 'small') {
        return nativeImage.createFromBuffer(fs.readFileSync(iconPath), {scaleFactor: 2})
    }
    return nativeImage.createFromPath(iconPath)
}

/** 创建主窗口并返回实例 */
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
            preload: path.join(__dirname, 'preload.js')
        }
    })

    win.loadFile(path.join(__dirname, 'index.html'))

    win.webContents.once('did-finish-load', () => {
        if (!app.isPackaged) win.webContents.openDevTools({mode: 'detach'})
        logger.info('WINDOW', '主页面加载完成')
    })

    // 关闭按钮隐藏到托盘，真正退出由 before-quit 标记放行
    win.on('close', (e) => {
        if (ctx.quitting) return
        e.preventDefault()
        win.hide()
        logger.debug('WINDOW', '窗口隐藏到托盘')
    })

    win.focus()
    logger.info('WINDOW', '主窗口已创建')
    return win
}

/** 创建系统托盘与右键菜单 */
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

    tray.on('click', () => toggleWindow())
    tray.on('right-click', () => tray.popUpContextMenu(menu))
    logger.info('TRAY', '托盘已就绪')
    return tray
}

/** 显示并聚焦主窗口 */
function showWindow() {
    if (!ctx.win || ctx.win.isDestroyed()) {
        ctx.win = createWindow()
        return ctx.win
    }
    ctx.win.show()
    ctx.win.focus()
    return ctx.win
}

/** 切换主窗口显示状态 */
function toggleWindow() {
    if (!ctx.win || ctx.win.isDestroyed()) return showWindow()
    if (ctx.win.isVisible()) ctx.win.hide()
    else showWindow()
}

/** macOS 设置 Dock 图标 */
function setDockIcon() {
    if (process.platform === 'darwin' && app.dock) {
        app.dock.setIcon(getIcon('large'))
    }
}

/**
 * 安装屏幕共享请求处理器
 * 自动选择第一块屏幕，不弹出系统选择器；异常时一律回调 null 终止请求。
 */
function setupDisplayMediaHandler() {
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
        desktopCapturer.getSources({types: ['screen']})
            .then(sources => {
                if (!Array.isArray(sources) || sources.length === 0) {
                    logger.error('SCREEN', '无可用屏幕源，拒绝录屏')
                    callback(null)
                    return
                }
                // 只传 video，避免 audio loopback 兼容问题
                callback({video: sources[0]})
                logger.info('SCREEN', '屏幕捕获源已分配', sources[0].name)
            })
            .catch(err => {
                logger.error('SCREEN', 'desktopCapturer 获取屏幕失败', err)
                callback(null)
            })
    }, {useSystemPicker: false})
    logger.info('SCREEN', '屏幕共享处理器已安装')
}

/** 应用激活：无窗口则重建，有窗口则显示 */
function activate() {
    if (BrowserWindow.getAllWindows().length === 0) {
        ctx.win = createWindow()
        logger.bindWindow(ctx.win)
    } else {
        showWindow()
    }
}

/** 窗口尺寸控制：macOS 用全屏语义，其余平台用最大化语义 */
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
