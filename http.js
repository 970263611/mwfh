'use strict'

/**
 * HTTP 传输模块
 *
 * 服务端：GET 收文字 / POST 收文件 / PUT 收 RTC 信令
 * 客户端：sendGet / sendPostFile / sendPutRtc
 *
 * 依赖通过 context 注入，日志通过 logger 统一输出，不再直接持有窗口与数据库引用。
 */

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const {URL} = require('node:url')

const ctx = require('./context')
const logger = require('./logger')

/** 日期格式化为 "年月日时分"，用于分钟级动态密钥 */
function timeKey(date) {
    const p = (n) => String(n).padStart(2, '0')
    return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}${p(date.getHours())}${p(date.getMinutes())}`
}

/** 当前分钟 / 前一分钟的密钥，容差 ±1 分钟 */
function nowSecret() {
    return md5('Hua' + ctx.db.data.secret + timeKey(new Date()))
}

function prevSecret() {
    return md5('Hua' + ctx.db.data.secret + timeKey(new Date(Date.now() - 60000)))
}

function md5(str) {
    return crypto.createHash('md5').update(str, 'utf8').digest('hex')
}

/** IPv6 地址作为 URL hostname 时需要去方括号 */
function cleanHost(host) {
    return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** 鉴权：本机密钥非空时校验请求头中的分钟密钥 */
function authorized(req) {
    if (ctx.db.data.secret === '') return true
    const secret = req.headers['mwfh-secret']
    return secret === nowSecret() || secret === prevSecret()
}

/** 去掉 URL host 的方括号，供 http.request 使用 */
function requestTarget(baseUrl) {
    const urlObj = new URL(baseUrl)
    return {
        urlObj,
        options: {
            hostname: cleanHost(urlObj.hostname),
            port: urlObj.port || undefined,
            path: urlObj.pathname + urlObj.search
        }
    }
}

/** 解析 GET query 参数 */
function parseGetParams(req) {
    const params = {}
    new URL(req.url, `http://${req.headers.host}`).searchParams.forEach((v, k) => {
        params[k] = v
    })
    return params
}

// ========== 服务端 ==========

const server = http.createServer((req, res) => {
    if (!authorized(req)) {
        logger.debug('HTTP', '鉴权失败', req.socket.remoteAddress)
        res.writeHead(403)
        res.end(JSON.stringify({code: 403}))
        return
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    const pathname = new URL(req.url, `http://${req.headers.host}`).pathname

    if (pathname !== '/') {
        res.writeHead(404)
        res.end(JSON.stringify({code: 404}))
        return
    }

    if (req.method === 'GET') {
        const params = parseGetParams(req)
        // 保留文案前缀，渲染层据此显示"复制"按钮
        logger.success(params.name || 'HTTP', `接收到新文字信息：${params.data || ''}`)
        res.end(JSON.stringify({code: 200}))
        return
    }

    if (req.method === 'POST') {
        savePostFile(req, ctx.db.data.saveFolderPath).then(result => {
            // 保留文案前缀，渲染层据此显示"打开位置"按钮
            logger.success(result.fields.name || 'HTTP', `接收到新文件：${result.fields.fileName}`)
            res.end(JSON.stringify({code: 200}))
        }).catch(err => {
            logger.error('HTTP', '文件接收失败', err)
            res.writeHead(500)
            res.end(JSON.stringify({code: 500, msg: err.message}))
        })
        return
    }

    if (req.method === 'PUT') {
        handleRtcSignal(req, res)
        return
    }

    res.writeHead(405)
    res.end(JSON.stringify({code: 405}))
})

/** 接收 RTC 信令并转发给渲染进程 */
function handleRtcSignal(req, res) {
    const type = req.headers['mwfh-rtc-type']
    const remotePort = req.headers['mwfh-my-port']
    const remoteSecret = req.headers['mwfh-my-secret']
    const chunks = []

    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
        try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            const remoteIp = req.socket.remoteAddress
            payload.addr = remoteIp
                ? (remoteIp.includes(':') ? `[${remoteIp}]:${remotePort}` : `${remoteIp}:${remotePort}`)
                : undefined
            payload.secret = remoteSecret

            logger.success('HTTP', `收到远程连接指令（${type}）：${JSON.stringify(payload.data)}`, payload.name)

            if (type === 'offer') ctx.win.webContents.send('rtc-recv', JSON.stringify(payload))
            else if (type === 'answer') ctx.win.webContents.send('rtc-callback', JSON.stringify(payload))

            res.end(JSON.stringify({code: 200}))
        } catch (err) {
            logger.error('HTTP', 'RTC 信令解析失败', err)
            res.writeHead(500)
            res.end(JSON.stringify({code: 500, msg: err.message}))
        }
    })
    req.on('error', err => {
        logger.error('HTTP', 'RTC 信令请求异常', err)
        res.writeHead(500)
        res.end(JSON.stringify({code: 500, msg: err.message}))
    })
}

// ========== 客户端 ==========

/**
 * 发送文字消息
 * @param {string} secret 对方密钥
 * @param {string} baseUrl 对方地址
 * @param {object} params 查询参数
 */
function sendGet(secret, baseUrl, params = {}) {
    return new Promise((resolve, reject) => {
        const {urlObj, options} = requestTarget(baseUrl)
        Object.entries(params).forEach(([k, v]) => urlObj.searchParams.set(k, String(v)))
        options.path = urlObj.pathname + urlObj.search

        const req = http.get({
            ...options,
            method: 'GET',
            headers: {'Mwfh-Secret': md5('Hua' + secret + timeKey(new Date()))}
        }, res => {
            let raw = ''
            res.setEncoding('utf8')
            res.on('data', chunk => raw += chunk)
            res.on('end', () => {
                // 状态码判定必须在 end 里做，先 resolve 再 reject 无效
                if (res.statusCode !== 200) {
                    reject(new Error('文字发送错误：' + res.statusCode))
                    return
                }
                try {
                    resolve(JSON.parse(raw))
                } catch {
                    resolve(raw)
                }
            })
        })

        req.on('error', reject)
        req.setTimeout(10000, () => {
            req.destroy()
            reject(new Error('文字发送超时'))
        })
    })
}

/**
 * 发送 RTC 信令（offer / answer）
 * @param {string} secret 对方密钥
 * @param {string} url 对方地址
 * @param {'offer'|'answer'} type
 * @param {object} payload
 */
function sendPutRtc(secret, url, type, payload = {}) {
    return new Promise((resolve, reject) => {
        const {options} = requestTarget(url)
        const body = JSON.stringify(payload)

        const req = http.request({
            ...options,
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(body),
                'Mwfh-Secret': md5('Hua' + secret + timeKey(new Date())),
                'Mwfh-My-Secret': ctx.db.data.secret,
                'Mwfh-Rtc-Type': type,
                'Mwfh-My-Port': ctx.args.port
            }
        }, res => {
            let raw = ''
            res.setEncoding('utf8')
            res.on('data', chunk => raw += chunk)
            res.on('end', () => {
                try {
                    const json = JSON.parse(raw)
                    if (res.statusCode !== 200) {
                        reject(new Error(`RTC传输错误：${res.statusCode} ${json.msg || ''}`))
                        return
                    }
                    resolve(json)
                } catch {
                    if (res.statusCode !== 200) reject(new Error(`RTC传输错误：${res.statusCode}`))
                    else resolve(raw)
                }
            })
        })

        req.on('error', reject)
        req.setTimeout(10000, () => {
            req.destroy()
            reject(new Error('RTC请求超时，请检查地址是否变化'))
        })
        req.write(body)
        req.end()
    })
}

/**
 * 流式上传文件（multipart/form-data）
 * @param {string} secret 对方密钥
 * @param {string} url 对方地址
 * @param {string} filePath 本地文件路径
 * @param {object} extraFields 附加表单字段
 * @param {string} fieldName 文件字段名
 */
function sendPostFile(secret, url, filePath, extraFields = {}, fieldName = 'file') {
    return new Promise((resolve, reject) => {
        const {options} = requestTarget(url)
        const fileName = path.basename(filePath)
        const boundary = `NodeFileBoundary_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`

        const req = http.request({
            ...options,
            port: options.port || 80,
            method: 'POST',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Mwfh-Secret': md5('Hua' + secret + timeKey(new Date()))
            }
        }, res => {
            let raw = ''
            res.setEncoding('utf8')
            res.on('data', chunk => raw += chunk)
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    reject(new Error('文件传输错误：' + res.statusCode))
                    return
                }
                try {
                    resolve(JSON.parse(raw))
                } catch {
                    resolve(raw)
                }
            })
        })

        req.on('error', reject)
        req.setTimeout(300000, () => {
            req.destroy()
            reject(new Error('文件上传超时'))
        })

        Object.entries(extraFields).forEach(([k, v]) => {
            req.write(`--${boundary}\r\n`)
            req.write(`Content-Disposition: form-data; name="${k}"\r\n\r\n`)
            req.write(`${String(v)}\r\n`)
        })

        req.write(`--${boundary}\r\n`)
        req.write(`Content-Disposition: form-data; name="${fieldName}"; filename="${encodeURIComponent(fileName)}"\r\n`)
        req.write('Content-Type: application/octet-stream\r\n\r\n')

        const stream = fs.createReadStream(filePath)
        stream.pipe(req, {end: false})
        stream.on('end', () => {
            req.write(`\r\n--${boundary}--\r\n`)
            req.end()
        })
        stream.on('error', err => {
            req.destroy()
            reject(err)
        })
    })
}

/**
 * 接收 multipart/form-data 并落盘
 * @param {http.IncomingMessage} req
 * @param {string} saveDir
 */
function savePostFile(req, saveDir) {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, {recursive: true})

        const ct = req.headers['content-type'] || ''
        const m = ct.match(/boundary=(.+)$/)
        if (!m) return reject(new Error('请求格式错误，非文件上传请求'))
        const boundary = Buffer.from('--' + m[1].trim())

        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
            const parts = splitBuffer(Buffer.concat(chunks), boundary)
            const fields = {}
            let fileResult = null

            parts.forEach(rawPart => {
                if (rawPart.length === 0) return
                if (rawPart[0] === 0x2d && rawPart[1] === 0x2d) return

                let part = rawPart
                if (part[0] === 0x0d && part[1] === 0x0a) part = part.slice(2)
                const headerEnd = part.indexOf('\r\n\r\n')
                if (headerEnd === -1) return

                const headerStr = part.slice(0, headerEnd).toString()
                const body = part.slice(headerEnd + 4)
                const nameM = headerStr.match(/name="([^"]+)"/)
                if (!nameM) return

                const fileM = headerStr.match(/filename="([^"]+)"/)
                if (fileM) {
                    // 只取文件名，阻断 ../ 路径穿越
                    const fileName = path.basename(decodeURIComponent(fileM[1]))
                    const content = body.slice(0, body.length - 2)
                    const filePath = path.join(saveDir, fileName)
                    fs.writeFileSync(filePath, content)
                    fileResult = {fileName, filePath, size: content.length}
                } else {
                    fields[nameM[1]] = body.toString('utf8').trim()
                }
            })

            if (!fileResult) return reject(new Error('未解析到上传文件'))
            resolve({...fileResult, fields})
        })
        req.on('error', reject)
    })
}

/** 按分隔符切割 Buffer，行为对齐 String.split */
function splitBuffer(buffer, separator) {
    const parts = []
    let offset = 0, idx
    while ((idx = buffer.indexOf(separator, offset)) !== -1) {
        parts.push(buffer.slice(offset, idx))
        offset = idx + separator.length
    }
    parts.push(buffer.slice(offset))
    return parts
}

// ========== 生命周期 ==========

server.on('error', err => {
    logger.error('HTTP', '传输服务异常', err)
})

function listen(port) {
    server.listen(port, () => {
        logger.success('HTTP', `服务启动成功：http://localhost:${port}`)
    })
}

/** 启动或重启传输服务；重启等待 close 回调后再 listen，避免端口占用竞态 */
function start() {
    const port = ctx.args.port ? Number(ctx.args.port) : 5216
    if (!ctx.args.port) ctx.args.port = port

    if (server.listening) {
        logger.info('HTTP', '正在重启传输服务', {port})
        server.close(err => {
            if (err) {
                logger.error('HTTP', '关闭旧服务失败', err)
                return
            }
            logger.info('HTTP', '旧服务已停止')
            listen(port)
        })
    } else {
        listen(port)
    }
}

module.exports = {start, sendGet, sendPostFile, sendPutRtc}
