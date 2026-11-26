'use strict'

/** 文字与文件发送 IPC：广播给全部已配置节点 */

const path = require('node:path')
const {ipcMain} = require('electron')

const ctx = require('../context')
const logger = require('../logger')
const http = require('../http')
const {normalizeAddr} = require('../utils')

function register() {
    ipcMain.on('sendT', (event, text) => {
        for (const node of ctx.db.data.nodes) {
            const addr = normalizeAddr(node.addr)
            http.sendGet(node.secret, addr, {
                name: ctx.db.data.nodeName,
                data: text
            }).then(() => {
                logger.success('TRANSFER', `[${node.addr}] 文字发送成功`)
            }).catch(err => {
                logger.error('TRANSFER', `[${node.addr}] 文字发送失败`, err)
            })
        }
    })

    ipcMain.on('sendF', (event, file) => {
        const fileName = path.basename(file)
        for (const node of ctx.db.data.nodes) {
            const addr = normalizeAddr(node.addr)
            http.sendPostFile(node.secret, addr, file, {
                name: ctx.db.data.nodeName,
                fileName
            }).then(() => {
                logger.success('TRANSFER', `[${node.addr}] 文件发送成功 [${fileName}]`)
            }).catch(err => {
                logger.error('TRANSFER', `[${node.addr}] 文件发送失败 [${fileName}]`, err)
            })
        }
    })
}

module.exports = {register}
