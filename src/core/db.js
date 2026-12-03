'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const {Low} = require('lowdb')
const {JSONFile} = require('lowdb/node')

const logger = require('./logger')

/** 按操作系统约定返回数据根目录：Windows 取 LOCALAPPDATA，macOS 取 Application Support，Linux 取 XDG_DATA_HOME */
function getAppDataDir(appName) {
    let basePath
    switch (process.platform) {
        case 'win32':
            basePath = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
            break
        case 'darwin':
            basePath = path.join(os.homedir(), 'Library', 'Application Support')
            break
        case 'linux':
            basePath = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
            break
        default:
            basePath = os.homedir()
    }
    return path.join(basePath, appName)
}

/**
 * 创建并加载 lowdb 实例，供 main.js 启动时注入 ctx.db。
 * 先确保数据目录存在，再读取 db.json；读取失败时沿用默认结构并记日志。
 * 合并默认字段后包装 write：落盘异常就地记录，调用方无需处理 Promise 拒绝。
 *
 * @param {object} appArgs 启动参数，dbDir 可覆盖默认数据目录
 * @returns {Promise<Low>} 已完成首次读取、带持久化数据的 lowdb 实例
 */
async function start(appArgs = {}) {
    const dbDir = appArgs.dbDir || getAppDataDir('mwfh')
    const dbFile = path.join(dbDir, 'db.json')

    // 先建目录：lowdb 写盘时会在同目录生成临时文件
    try {
        fs.mkdirSync(dbDir, {recursive: true})
    } catch (err) {
        logger.error('DB', '无法创建数据目录，程序数据无法保存', err)
        throw err
    }

    const defaultData = {
        nodeName: '',
        traces: [],
        nodes: [],
        saveFolderPath: '',
        secret: '',
        autoLaunch: false,
        keepAwake: false
    }

    const db = new Low(new JSONFile(dbFile), defaultData)
    try {
        await db.read()
    } catch (err) {
        logger.warn('DB', '历史数据读取失败，已按空数据启动', err)
    }
    db.data = {...defaultData, ...(db.data || {})}

    // 包装 write：写盘失败就地记日志，调用方无需处理 Promise 拒绝
    const rawWrite = db.write.bind(db)
    db.write = async () => {
        try {
            await rawWrite()
        } catch (err) {
            logger.error('DB', '设置或日志未能保存到本地文件', err)
        }
    }

    return db
}

module.exports = {start}
