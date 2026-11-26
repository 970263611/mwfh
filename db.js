'use strict'

const path = require('node:path')
const os = require('node:os')
const {Low} = require('lowdb')
const {JSONFile} = require('lowdb/node')

const logger = require('./logger')

/** 按平台选择应用数据目录，遵循各系统惯例 */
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
 * 初始化数据库
 * 读操作完成后再返回实例，消除首帧 IPC 读到空数据的竞态。
 *
 * @param {object} appArgs 启动参数，可用 dbDir 指定目录
 * @returns {Promise<Low>}
 */
async function start(appArgs = {}) {
    const dbFile = appArgs.dbDir
        ? path.join(appArgs.dbDir, 'db.json')
        : path.join(getAppDataDir('mwfh'), 'db.json')

    const defaultData = {
        nodeName: '',
        traces: [],
        nodes: [],
        saveFolderPath: '',
        secret: ''
    }

    const db = new Low(new JSONFile(dbFile), defaultData)
    try {
        await db.read()
    } catch (err) {
        logger.warn('DB', '读取失败，使用默认数据', err)
    }
    db.data = {...defaultData, ...(db.data || {})}

    logger.info('DB', '数据库已加载', {
        path: dbFile,
        nodes: db.data.nodes.length,
        traces: db.data.traces.length
    })
    return db
}

module.exports = {start}
