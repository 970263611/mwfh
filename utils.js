'use strict'

const os = require('os')

/** 排除的虚拟网卡关键词，优先级越高越靠前 */
const EXCLUDE_IFACE = ['vm', 'virtual', 'vbox', 'wsl', 'docker', 'vpn', 'loopback', 'tun', 'tap']
const PRIORITY_IFACE = ['eth', 'en', '以太网', 'wlan', 'wi-fi', '无线']

/**
 * 获取本机 MAC 地址（默认节点名）
 * 优先物理网卡，按常见网卡命名关键词排序。
 * @returns {string} 找不到时返回空串
 */
function getMac() {
    const interfaces = os.networkInterfaces()
    const candidates = []

    for (const name of Object.keys(interfaces)) {
        const lower = name.toLowerCase()
        if (EXCLUDE_IFACE.some(k => lower.includes(k))) continue

        for (const iface of interfaces[name] || []) {
            if (iface.internal || iface.family !== 'IPv4') continue
            if (!iface.mac || iface.mac === '00:00:00:00:00:00') continue

            const idx = PRIORITY_IFACE.findIndex(k => lower.includes(k))
            candidates.push({mac: iface.mac, priority: idx === -1 ? 99 : idx})
        }
    }

    candidates.sort((a, b) => a.priority - b.priority)
    return candidates.length ? candidates[0].mac : ''
}

/**
 * 补全节点地址协议头
 * @param {string} addr
 * @returns {string}
 */
function normalizeAddr(addr) {
    if (!addr) return addr
    return /^https?:\/\//i.test(addr) ? addr : 'http://' + addr
}

module.exports = {getMac, normalizeAddr}
