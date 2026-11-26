'use strict'

/** 节点管理 IPC：增删改查，数据落在 ctx.db */

const {ipcMain} = require('electron')
const ctx = require('../context')
const logger = require('../logger')

function register() {
    ipcMain.on('addNode', async (event, node) => {
        const saved = ctx.db.data.nodes.find(n => n.name === node.name)
        if (saved) {
            saved.addr = node.addr
        } else {
            ctx.db.data.nodes.push(node)
        }
        await ctx.db.write()
        logger.info('NODE', '节点已保存', node.name)
    })

    ipcMain.on('updateNode', async (event, node) => {
        const saved = ctx.db.data.nodes.find(n => n.name === node.name)
        if (saved) {
            saved.addr = node.addr
            saved.secret = node.secret
        } else {
            ctx.db.data.nodes.push(node)
        }
        await ctx.db.write()
        logger.info('NODE', '节点已更新', node.name)
    })

    ipcMain.on('delNode', async (event, node) => {
        ctx.db.data.nodes = ctx.db.data.nodes.filter(n => n.name !== node.name)
        await ctx.db.write()
        logger.info('NODE', '节点已删除', node.name)
    })

    ipcMain.handle('get-nodes', async () => ctx.db.data.nodes)
}

module.exports = {register}
