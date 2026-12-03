'use strict'

/** 文字与文件发送 IPC：按页面选择的目标节点定向发送，不再全量广播 */

const path = require('node:path')
const fs = require('node:fs')
const {ipcMain} = require('electron')

const ctx = require('../../core/context')
const logger = require('../../core/logger')
const http = require('../http')
const {normalizeAddr, formatBytes} = require('../../core/utils')

/**
 * 筛选本次发送的目标节点。
 * @param {string[]|undefined} addrs 页面定向选择的节点地址列表；空时视为未选择
 * @returns {{nodes: Array, missing: boolean}} 命中的节点；missing=true 表示无可发目标
 */
function pickNodes(addrs) {
    const wanted = Array.isArray(addrs) && addrs.length ? new Set(addrs) : null
    const nodes = (ctx.db.data.nodes || []).filter(n => n && n.addr && (!wanted || wanted.has(n.addr)))
    return {nodes, missing: !nodes.length}
}

function register() {
    ipcMain.on('sendT', (event, text, addrs) => {
        const {nodes, missing} = pickNodes(addrs)
        if (missing) {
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
                // 把失败原因与排查方向写入追踪面板：403 指向密钥，超时指向地址或在线状态
                const reason = err && err.message ? err.message : String(err)
                const hint = reason.includes('超时')
                    ? '对方未响应，请确认对方在线且地址端口可达'
                    : reason.includes('403') ? '密钥不匹配，请核对通讯密钥' : ''
                logger.error('TRANSFER', `[${node.addr}] 文字发送失败（${reason}）${hint ? '：' + hint : ''}`)
            })
        }
    })

    ipcMain.on('sendF', (event, file, addrs) => {
        const fileName = path.basename(file)
        let sizeText = ''
        try {
            const bytes = fs.statSync(file).size
            sizeText = `（${formatBytes(bytes)}）`
        } catch {
            // 取不到文件大小时跳过尺寸提示，仍继续发送
        }
        const {nodes, missing} = pickNodes(addrs)
        if (missing) {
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
