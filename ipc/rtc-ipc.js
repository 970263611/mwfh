'use strict'

/** RTC 信令转发 IPC：offer / answer 经 HTTP 服务送达对端 */

const {ipcMain, screen} = require('electron')

const ctx = require('../context')
const logger = require('../logger')
const http = require('../http')
const {normalizeAddr} = require('../utils')

function register() {
    ipcMain.on('viewOtherNode', async (event, node, data) => {
        const addr = normalizeAddr(node.addr)
        http.sendPutRtc(node.secret, addr, 'offer', {
            name: ctx.db.data.nodeName,
            data
        }).then(() => {
            logger.success('RTC', `[${node.name}] 查看屏幕请求已送达`)
        }).catch(err => {
            logger.error('RTC', `[${node.name}] 查看屏幕请求失败`, err)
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
        }).then(() => {
            logger.success('RTC', `[${node.addr}] 查看屏幕响应成功`)
        }).catch(err => {
            logger.error('RTC', `[${node.addr}] 查看屏幕响应失败`, err)
        })
    })
}

module.exports = {register}
