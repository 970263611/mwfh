'use strict'

/** RTC 信令转发 IPC：viewOtherNode 发 offer，callbackViewNode 发 answer，均经 http.sendPutRtc 送达对端 */

const {ipcMain, screen} = require('electron')

const ctx = require('../../core/context')
const logger = require('../../core/logger')
const http = require('../http')
const {normalizeAddr} = require('../../core/utils')

function register() {
    ipcMain.on('viewOtherNode', async (event, node, data) => {
        const addr = normalizeAddr(node.addr)
        http.sendPutRtc(node.secret, addr, 'offer', {
            name: ctx.db.data.nodeName,
            data
        }).catch(err => {
            logger.error('RTC', `向【${node.name}】发起观看请求失败，请检查对方是否在线`, err)
            if (ctx.win && !ctx.win.isDestroyed()) ctx.win.webContents.send('rtc-exit')
        })
    })

    ipcMain.on('callbackViewNode', async (event, node, data) => {
        const addr = normalizeAddr(node.addr)
        const primary = screen.getPrimaryDisplay()
        http.sendPutRtc(node.secret, addr, 'answer', {
            name: ctx.db.data.nodeName,
            screen: {width: primary.size.width, height: primary.size.height},
            data
        }).catch(err => {
            logger.error('RTC', `[${node.addr}] 查看屏幕响应失败，请检查对方是否在线`, err)
            // 响应发送失败时向渲染层发 disconnect-controlled，通知被控端清理遮罩并退出被控态。
            if (ctx.win && !ctx.win.isDestroyed()) {
                ctx.win.webContents.send('disconnect-controlled')
            }
        })
    })
}

module.exports = {register}
