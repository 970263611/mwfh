const os = require('os')
const https = require('https')

const logger = require('./logger')

/**
 * 获取本机公网 IPv6 地址：先向 v6.ident.me 查询出口地址，取不到时改从网卡筛选。
 * 由 message.js 启动时调用，结果存入 ctx.ipv6，经 get-public-ipv6 IPC 提供给渲染层。
 * @returns {Promise<string|null>} 公网 IPv6 地址，获取不到返回 null
 */
async function getPublicIPv6() {
    // 首选：向外部服务查询当前出口 IPv6
    try {
        const ipv6 = await fetchIpv6ByNet()
        if (ipv6) return ipv6
    } catch (err) {
        logger.debug('NETWORK', '在线查询 IPv6 失败，改从网卡读取', err)
    }
    // 回退：扫描本地网卡，筛选稳定的全球单播 IPv6
    const fallback = getStableIpv6FromCard()
    if (!fallback) logger.debug('NETWORK', '本机未检测到公网 IPv6')
    return fallback
}

/**
 * 通过 v6.ident.me 以 IPv6 发起请求，读取响应体作为出口地址。
 * 3 秒内无响应或请求出错即结束，由调用方决定是否回退到网卡读取。
 * @returns {Promise<string|null>} 出口 IPv6 字符串；无内容返回 null，错误则 rejected
 */
function fetchIpv6ByNet() {
    return new Promise((resolve, reject) => {
        const req = https.get({
            hostname: 'v6.ident.me',
            family: 6,           // 强制使用 IPv6 族发起连接
            timeout: 3000
        }, res => {
            let buf = ''
            res.on('data', chunk => buf += chunk.toString().trim())
            res.on('end', () => resolve(buf || null))
        })
        req.on('error', reject)
        req.setTimeout(3000, () => {
            req.destroy()
            reject(new Error('timeout'))
        })
    })
}

/**
 * 遍历 os.networkInterfaces()，返回首个稳定公网 IPv6 地址。
 * 排除回环、链路本地（fe80:）、私有 ULA（fd 开头）与临时隐私地址。
 * @returns {string|null} 首个符合条件的全球单播地址，无则返回 null
 */
function getStableIpv6FromCard() {
    const interfaces = os.networkInterfaces()

    for (const ifName of Object.keys(interfaces)) {
        const addrList = interfaces[ifName]

        for (const info of addrList) {
            // 跳过回环等非外部网卡地址
            if (info.family !== 'IPv6' || info.internal) continue

            const ip = info.address

            // 排除链路本地与私有 ULA 段
            if (ip.startsWith('fe80:') || ip.startsWith('fd')) continue

            // 仅保留 2/3 开头的全球单播地址
            if (!/^[23]/.test(ip)) continue

            // 跳过系统临时隐私地址
            const isTemp = info.flags?.some(f => f === 'temporary')
            if (isTemp) continue

            // 首个匹配项即作为结果返回
            return ip
        }
    }

    return null
}

module.exports = {
    getPublicIPv6
}
