'use strict'

/** 配置、文件选择与追踪日志 IPC */

const fs = require('node:fs')
const os = require('os')
const path = require('node:path')
const {app, dialog, shell, ipcMain, clipboard} = require('electron')

const ctx = require('../context')
const logger = require('../logger')
const http = require('../http')
const {getMac} = require('../utils')

/** 取得可用保存目录，失效时回退到系统下载目录 */
async function ensureSaveFolder() {
    if (!ctx.db.data.saveFolderPath || !fs.existsSync(ctx.db.data.saveFolderPath)) {
        try {
            ctx.db.data.saveFolderPath = app.getPath('downloads')
        } catch {
            ctx.db.data.saveFolderPath = os.homedir()
        }
        await ctx.db.write()
        logger.info('CONFIG', '保存目录已重置', ctx.db.data.saveFolderPath)
    }
    return ctx.db.data.saveFolderPath
}

function register() {
    ipcMain.on('saveFolderPath', async (event, p) => {
        ctx.db.data.saveFolderPath = p
        await ctx.db.write()
        logger.info('CONFIG', '保存路径已更新', p)
    })

    ipcMain.on('saveNodeName', async (event, nodeName) => {
        ctx.db.data.nodeName = nodeName
        await ctx.db.write()
        logger.info('CONFIG', '节点名称已更新', nodeName)
    })

    ipcMain.on('addTrace', async (event, trace) => {
        ctx.db.data.traces.unshift(trace)
        await ctx.db.write()
    })

    ipcMain.on('clearTrace', async () => {
        ctx.db.data.traces = []
        await ctx.db.write()
    })

    // 仅允许定位保存目录内的文件，阻断路径穿越
    ipcMain.on('showItem', (event, fileName) => {
        const base = ctx.db.data.saveFolderPath
        if (!base) {
            logger.warn('CONFIG', '保存目录未设置，跳过定位文件')
            return
        }
        const fullPath = path.join(base, path.basename(fileName))
        if (fs.existsSync(fullPath)) {
            shell.showItemInFolder(fullPath)
        } else if (fs.existsSync(base)) {
            shell.openPath(base)
        } else {
            logger.warn('CONFIG', '文件与保存目录均不存在', fileName)
        }
    })

    ipcMain.handle('get-save-folder-path', ensureSaveFolder)

    ipcMain.handle('get-node-name', async () => {
        if (!ctx.db.data.nodeName) {
            ctx.db.data.nodeName = getMac()
            await ctx.db.write()
            logger.info('CONFIG', '节点名称自动生成', ctx.db.data.nodeName)
        }
        return ctx.db.data.nodeName
    })

    ipcMain.handle('get-traces', async () => ctx.db.data.traces)

    // 走主进程系统剪贴板：渲染层 file:// 下 navigator.clipboard 非安全上下文，
    // 窗口失焦或系统策略会抛 NotAllowedError，复制 PowerShell 指令时直接失败。
    ipcMain.handle('copy-text', async (event, text) => {
        try {
            clipboard.writeText(String(text == null ? '' : text))
            return true
        } catch (err) {
            logger.error('CONFIG', '复制文字到剪贴板失败', err)
            return false
        }
    })

    ipcMain.handle('select-files', async () => {
        const {canceled, filePaths} = await dialog.showOpenDialog({
            properties: ['openFile', 'multiSelections']
        })
        return canceled ? [] : filePaths
    })

    ipcMain.handle('select-save-folder', async () => {
        let defaultPath = ctx.db.data.saveFolderPath
        if (!defaultPath || !fs.existsSync(defaultPath)) defaultPath = app.getPath('downloads')
        const {canceled, filePaths} = await dialog.showOpenDialog({
            defaultPath,
            properties: ['openDirectory']
        })
        return canceled ? [] : filePaths
    })

    ipcMain.handle('get-my-secret', async () => {
        if (!ctx.db.data.secret) {
            ctx.db.data.secret = ''
            await ctx.db.write()
        }
        return ctx.db.data.secret
    })

    ipcMain.on('saveMySecret', async (event, secret) => {
        ctx.db.data.secret = secret
        await ctx.db.write()
        http.start()
        logger.info('CONFIG', '通讯密钥已更新，传输服务已重启')
    })

    ipcMain.handle('get-public-ipv6', async () => ctx.ipv6)
}

module.exports = {register}
