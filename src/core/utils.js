'use strict'

const os = require('os')

/** 需排除的虚拟网卡名称关键词，匹配到即跳过该网卡 */
const EXCLUDE_IFACE = ['vm', 'virtual', 'vbox', 'wsl', 'docker', 'vpn', 'loopback', 'tun', 'tap']
const PRIORITY_IFACE = ['eth', 'en', '以太网', 'wlan', 'wi-fi', '无线']

/**
 * 从 os.networkInterfaces() 选取优先网卡的 MAC 地址，作为节点默认名。
 * 排除虚拟网卡与无效 MAC，按 eth/en/以太网等命名关键词排序取首位。
 * @returns {string} 选中的 MAC 地址；无可用网卡时返回空串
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
 * 为不含 http 协议头的节点地址补上 http://，已带协议的地址原样返回。
 * 发送文字、文件与 RTC 信令前由各 IPC 处理器调用。
 * @param {string} addr 节点地址
 * @returns {string} 带协议头的地址
 */
function normalizeAddr(addr) {
    if (!addr) return addr
    return /^https?:\/\//i.test(addr) ? addr : 'http://' + addr
}

/**
 * 将字节数格式化为带 KB/MB/GB/TB 单位的可读字符串，供传输日志展示。
 * @param {number} bytes 字节数
 * @returns {string} 如 "1.2 MB"、"512 B"；非法值返回 "0 B"
 */
function formatBytes(bytes) {
    const n = Number(bytes)
    if (!Number.isFinite(n) || n < 0) return '0 B'
    if (n < 1024) return `${n} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let value = n / 1024, i = 0
    while (value >= 1024 && i < units.length - 1) { value /= 1024; i++ }
    return `${value.toFixed(1)} ${units[i]}`
}

module.exports = {getMac, normalizeAddr, formatBytes}
