'use strict'

/** 节点管理 IPC：addNode / updateNode / delNode 写入 ctx.db.data.nodes，get-nodes 返回节点列表 */

const {ipcMain} = require('electron')
const ctx = require('../../core/context')

function register() {
    ipcMain.on('addNode', async (event, node) => {
        const saved = ctx.db.data.nodes.find(n => n.name === node.name)
        if (saved) {
            saved.addr = node.addr
        } else {
            ctx.db.data.nodes.push(node)
        }
        await ctx.db.write()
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
    })

    ipcMain.on('delNode', async (event, node) => {
        ctx.db.data.nodes = ctx.db.data.nodes.filter(n => n.name !== node.name)
        await ctx.db.write()
    })

    ipcMain.handle('get-nodes', async () => ctx.db.data.nodes)
}

module.exports = {register}
