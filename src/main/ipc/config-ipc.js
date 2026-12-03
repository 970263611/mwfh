'use strict'

/** 配置读写、文件与目录选择、追踪日志、剪贴板与公网 IPv6 查询 IPC */

const fs = require('node:fs')
const os = require('os')
const path = require('node:path')
const {app, dialog, shell, ipcMain, clipboard} = require('electron')

const ctx = require('../../core/context')
const logger = require('../../core/logger')
const http = require('../http')
const {getMac} = require('../../core/utils')

/** 返回可用的保存目录；路径为空或不存在时回退到系统下载目录并写入配置 */
async function ensureSaveFolder() {
    if (!ctx.db.data.saveFolderPath || !fs.existsSync(ctx.db.data.saveFolderPath)) {
        try {
            ctx.db.data.saveFolderPath = app.getPath('downloads')
        } catch {
            ctx.db.data.saveFolderPath = os.homedir()
        }
        await ctx.db.write()
    }
    return ctx.db.data.saveFolderPath
}

function register() {
    ipcMain.on('saveFolderPath', async (event, p) => {
        ctx.db.data.saveFolderPath = p
        await ctx.db.write()
    })

    ipcMain.on('saveNodeName', async (event, nodeName) => {
        ctx.db.data.nodeName = nodeName
        await ctx.db.write()
    })

    // 渲染层日志转交主进程统一出口：写库、去重、推送刷新各只做一次
    ipcMain.on('addTrace', (event, trace) => {
        logger.writeTrace(trace)
    })

    ipcMain.on('clearTrace', async () => {
        ctx.db.data.traces = []
        await ctx.db.write()
    })

    // 仅用文件名拼接到保存目录，阻断路径穿越
    ipcMain.on('showItem', (event, fileName) => {
        const base = ctx.db.data.saveFolderPath
        if (!base) {
            logger.warn('CONFIG', '尚未设置保存目录，无法打开文件位置')
            return
        }
        const fullPath = path.join(base, path.basename(fileName))
        if (fs.existsSync(fullPath)) {
            shell.showItemInFolder(fullPath)
        } else if (fs.existsSync(base)) {
            shell.openPath(base)
        } else {
            logger.warn('CONFIG', '找不到该文件或保存目录', fileName)
        }
    })

    ipcMain.handle('get-save-folder-path', ensureSaveFolder)

    ipcMain.handle('get-node-name', async () => {
        if (!ctx.db.data.nodeName) {
            ctx.db.data.nodeName = getMac()
            await ctx.db.write()
        }
        return ctx.db.data.nodeName
    })

    ipcMain.handle('get-traces', async () => ctx.db.data.traces)

    // 通过主进程剪贴板写入文本，供渲染层在 file:// 环境下复制命令使用。
    ipcMain.handle('copy-text', async (event, text) => {
        try {
            clipboard.writeText(String(text == null ? '' : text))
            return true
        } catch (err) {
            logger.error('CONFIG', '复制文字失败，请检查系统剪贴板权限', err)
            return false
        }
    })

    // 读取系统剪贴板文本，供远控会话的剪贴板互通轮询使用
    ipcMain.handle('get-clipboard-text', async () => {
        try {
            return clipboard.readText()
        } catch (err) {
            logger.error('CONFIG', '读取剪贴板失败，请检查系统剪贴板权限', err)
            return ''
        }
    })

    ipcMain.handle('select-files', async () => chooseFiles())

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
    })

    ipcMain.handle('get-public-ipv6', async () => ctx.ipv6)
}

/** 弹出多选文件对话框并返回路径；Windows 原生透明接收窗口的点击也复用此入口 */
async function chooseFiles() {
    const {canceled, filePaths} = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections']
    })
    return canceled ? [] : filePaths
}

module.exports = {register, chooseFiles}
