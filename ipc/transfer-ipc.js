'use strict'

/** 文字与文件发送 IPC：广播给全部已配置节点 */

const path = require('node:path')
const fs = require('node:fs')
const {ipcMain} = require('electron')

const ctx = require('../context')
const logger = require('../logger')
const http = require('../http')
const {normalizeAddr, formatBytes} = require('../utils')

function register() {
    ipcMain.on('sendT', (event, text) => {
        const nodes = (ctx.db.data.nodes || []).filter(n => n && n.addr)
        if (!nodes.length) {
            logger.warn('TRANSFER', '没有可发送的节点，请先在节点配置中添加对方地址')
            return
        }
        for (const node of nodes) {
            const addr = normalizeAddr(node.addr)
            http.sendGet(node.secret, addr, {
                name: ctx.db.data.nodeName,
                data: text
            }).then(() => {
                logger.success('TRANSFER', `[${node.addr}] 文字发送成功`)
            }).catch(err => {
                // 把失败原因直接写进追踪面板：403 多为对方密钥不匹配，超时多为地址/端口不通
                const reason = err && err.message ? err.message : String(err)
                logger.error('TRANSFER', `[${node.addr}] 文字发送失败（${reason}）`)
            })
        }
    })

    ipcMain.on('sendF', (event, file) => {
        const fileName = path.basename(file)
        let sizeText = ''
        try {
            const bytes = fs.statSync(file).size
            sizeText = `（${formatBytes(bytes)}）`
        } catch {
            // 文件读取失败时不阻塞发送，由 sendPostFile 报错并落日志
        }
        const nodes = (ctx.db.data.nodes || []).filter(n => n && n.addr)
        if (!nodes.length) {
            logger.warn('TRANSFER', '没有可发送的节点，文件未发送', fileName)
            return
        }
        for (const node of nodes) {
            const addr = normalizeAddr(node.addr)
            const started = Date.now()
            logger.info('TRANSFER', `[${node.addr}] 开始发送文件 [${fileName}]${sizeText}`)
            http.sendPostFile(node.secret, addr, file, {
                name: ctx.db.data.nodeName,
                fileName
            }).then(() => {
                logger.success('TRANSFER', `[${node.addr}] 文件发送完成 [${fileName}]${sizeText}，耗时 ${Date.now() - started}ms`)
            }).catch(err => {
                const reason = err && err.message ? err.message : String(err)
                logger.error('TRANSFER', `[${node.addr}] 文件发送失败 [${fileName}]（${reason}）`)
            })
        }
    })
}

module.exports = {register}
