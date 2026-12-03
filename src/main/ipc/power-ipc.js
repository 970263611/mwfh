'use strict'

/**
 * 开机自启动与屏幕常亮（不锁屏）IPC。
 *
 * 自启动：Windows 写 HKCU Run 键（app.setLoginItemSettings，用户级免管理员）、
 * macOS 走系统登录项（仅打包后的 app，dev 模式的 electron 二进制无法注册）、
 * Linux 无内置 API，手写 ~/.config/autostart/mwfh.desktop。
 *
 * 不锁屏：powerSaveBlocker('prevent-display-sleep') 阻止熄屏、屏保、休眠与
 * 空闲自动锁屏（SetThreadExecutionState / IOPMAssertion）。只对「空闲触发」
 * 生效；安全软件/用户主动调 LockWorkStation、强制关机属于系统行为，无法拦截。
 */

const {app, ipcMain, powerSaveBlocker} = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const ctx = require('../../core/context')
const logger = require('../../core/logger')

let blockerId = null

/** Linux 自启动条目路径：XDG_CONFIG_HOME 优先，回退 ~/.config/autostart */
function linuxAutostartFile() {
    const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
    return path.join(configHome, 'autostart', 'mwfh.desktop')
}

/** 写/删 autostart .desktop 条目；写入失败返回 false 由上层记日志 */
function writeLinuxAutostart(on) {
    const file = linuxAutostartFile()
    if (!on) {
        try {
            fs.rmSync(file, {force: true})
            return true
        } catch (err) {
            logger.error('POWER', '移除 Linux 自启动条目失败', err)
            return false
        }
    }
    try {
        fs.mkdirSync(path.dirname(file), {recursive: true})
        // 路径含空格时 Exec 需引号；引号需转义防止破坏 .desktop 语法
        const exec = '"' + process.execPath.replace(/"/g, '') + '"'
        const content = [
            '[Desktop Entry]',
            'Type=Application',
            'Version=1.0',
            'Name=mwfh',
            'Comment=mwfh 开机自启动',
            'Exec=' + exec,
            'X-GNOME-Autostart-enabled=true'
        ].join('\n') + '\n'
        fs.writeFileSync(file, content)
        return true
    } catch (err) {
        logger.error('POWER', '写入 Linux 自启动条目失败', err)
        return false
    }
}

/**
 * 应用登录项设置；返回是否真正生效。
 * macOS dev 模式（app.isPackaged=false）注册的是 electron 二进制，直接判不支持。
 * @param {boolean} on 是否开机启动
 */
function applyAutoLaunch(on) {
    if (process.platform === 'linux') return writeLinuxAutostart(on)
    if (!app.isPackaged) return false
    try {
        app.setLoginItemSettings({openAtLogin: !!on, path: process.execPath})
        return true
    } catch (err) {
        logger.error('POWER', '设置开机自启动失败', err)
        return false
    }
}

/** 开/关屏幕常亮电源请求；blockerId 复用，避免重复 start 泄漏 */
function applyKeepAwake(on) {
    if (on) {
        if (blockerId === null || !powerSaveBlocker.isStarted(blockerId)) {
            blockerId = powerSaveBlocker.start('prevent-display-sleep')
        }
        logger.info('POWER', '屏幕常亮已开启：阻止熄屏/屏保/休眠/空闲锁屏')
    } else {
        stopKeepAwake()
        logger.info('POWER', '屏幕常亮已关闭')
    }
}

function stopKeepAwake() {
    if (blockerId !== null && powerSaveBlocker.isStarted(blockerId)) {
        powerSaveBlocker.stop(blockerId)
    }
    blockerId = null
}

/** 应用启动后恢复持久化开关：校正登录项路径、恢复常亮电源请求 */
function restoreOnStart() {
    if (!ctx.db || !ctx.db.data) return
    if (ctx.db.data.autoLaunch && app.isPackaged) applyAutoLaunch(true)
    if (ctx.db.data.keepAwake) applyKeepAwake(true)
}

function register() {
    ipcMain.handle('get-auto-launch', async () => !!ctx.db.data.autoLaunch)

    // 立即生效型开关：toggle 即写库并调系统 API，不依赖设置弹窗的保存按钮；
    // 返回实际生效状态（未打包/平台不支持时 false），渲染层据此回弹开关
    ipcMain.handle('set-auto-launch', async (event, on) => {
        const want = !!on
        const ok = applyAutoLaunch(want)
        ctx.db.data.autoLaunch = ok ? want : false
        await ctx.db.write()
        if (want && !ok) logger.warn('POWER', '开机自启动未生效：应用未打包或平台不支持')
        return ctx.db.data.autoLaunch
    })

    ipcMain.handle('get-keep-awake', async () => {
        return blockerId !== null && powerSaveBlocker.isStarted(blockerId)
    })

    ipcMain.handle('set-keep-awake', async (event, on) => {
        const want = !!on
        applyKeepAwake(want)
        ctx.db.data.keepAwake = want
        await ctx.db.write()
        return ctx.db.data.keepAwake
    })
}

module.exports = {register, restoreOnStart, stopKeepAwake}
