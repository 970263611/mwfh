'use strict'

/**
 * HTTP 传输模块：服务端按方法分发请求，客户端提供对应的发送能力。
 * 服务端：GET 收文字 / POST 收文件 / PUT 收 RTC 信令。
 * 客户端：sendGet / sendPostFile / sendPutRtc，由各 IPC 处理器调用。
 * 窗口与数据库引用从 ctx 读取，日志统一经 logger 输出。
 */

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const {URL} = require('node:url')

const ctx = require('../core/context')
const logger = require('../core/logger')
const {formatBytes} = require('../core/utils')

/** 把日期格式化为年月日时分，作为分钟级动态密钥的时间因子 */
function timeKey(date) {
    const p = (n) => String(n).padStart(2, '0')
    return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}${p(date.getHours())}${p(date.getMinutes())}`
}

/** 用本机密钥与当前分钟算出请求校验值，供服务端比对当前或前一分钟 */
function nowSecret() {
    return md5('Hua' + ctx.db.data.secret + timeKey(new Date()))
}

function prevSecret() {
    return md5('Hua' + ctx.db.data.secret + timeKey(new Date(Date.now() - 60000)))
}

function md5(str) {
    return crypto.createHash('md5').update(str, 'utf8').digest('hex')
}

/** 去掉 IPv6 主机名外层的方括号，使其可作为 http.request 的 hostname */
function cleanHost(host) {
    return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** 校验 mwfh-secret 请求头；本机密钥为空时直接放行，否则比对当前与前一分钟密钥 */
function authorized(req) {
    if (ctx.db.data.secret === '') return true
    const secret = req.headers['mwfh-secret']
    return secret === nowSecret() || secret === prevSecret()
}

/** 解析目标地址为 URL 对象及 http.request 选项，hostname 已去除方括号 */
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

/** 将 GET 请求的查询串解析为键值对象，文字内容取自 data 字段 */
function parseGetParams(req) {
    const params = {}
    new URL(req.url, `http://${req.headers.host}`).searchParams.forEach((v, k) => {
        params[k] = v
    })
    return params
}

// ===== 服务端：接收文字、文件与 RTC 信令 =====

/**
 * 上传超时判定参数：进度看门狗每 UPLOAD_CHECK_MS 检查一次，
 * 仅当连续 UPLOAD_STALL_MS 内没有任何字节推进才判为超时。
 * 持续慢速传输会不断续期，不受固定空闲时间限制。
 */
const UPLOAD_STALL_MS = 10 * 60 * 1000   // 零进度持续时长阈值：10 分钟
const UPLOAD_CHECK_MS = 30 * 1000        // 进度检查间隔：30 秒

const server = http.createServer((req, res) => {
    if (!authorized(req)) {
        logger.debug('HTTP', '请求密钥不匹配，已拒绝', req.socket.remoteAddress)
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
        // 以发送方名称作为日志前缀，渲染层据此显示"复制"按钮
        logger.success(params.name || 'HTTP', `接收到新文字信息：${params.data || ''}`)
        res.end(JSON.stringify({code: 200}))
        return
    }

    if (req.method === 'POST') {
        const from = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '未知来源'
        const started = Date.now()
        logger.info('HTTP', `开始接收文件，来源 ${from}`)
        savePostFile(req, ctx.db.data.saveFolderPath).then(result => {
            // 以文件名作为日志前缀，渲染层据此显示"打开位置"按钮
            logger.success(result.fields.name || 'HTTP', `接收到新文件：${result.fields.fileName}`)
            logger.info('HTTP', `文件接收完成 [${result.fields.fileName}]（${formatBytes(result.size)}，耗时 ${Date.now() - started}ms）`)
            res.end(JSON.stringify({code: 200}))
        }).catch(err => {
            logger.error('HTTP', '文件接收失败', err)
            // 仅在响应头未写出时设置状态码，避免重复 writeHead 中断连接
            if (!res.headersSent) res.writeHead(500)
            if (!res.writableEnded) res.end(JSON.stringify({code: 500, msg: err.message}))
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

/** 解析 PUT 请求体，补全对端地址与密钥后按类型转发给渲染进程 */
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

            if (type === 'offer') ctx.win.webContents.send('rtc-recv', JSON.stringify(payload))
            else if (type === 'answer') ctx.win.webContents.send('rtc-callback', JSON.stringify(payload))

            res.end(JSON.stringify({code: 200}))
        } catch (err) {
            logger.error('HTTP', '远程连接指令解析失败', err)
            res.writeHead(500)
            res.end(JSON.stringify({code: 500, msg: err.message}))
        }
    })
    req.on('error', err => {
        logger.error('HTTP', '远程连接指令传输异常', err)
        // 与 POST 分支同样规避重复 writeHead：响应头已发出时只结束响应，确保错误码可靠送达。
        if (!res.headersSent) res.writeHead(500)
        if (!res.writableEnded) res.end(JSON.stringify({code: 500, msg: err.message}))
    })
}

// ===== 客户端：向对端发送文字、RTC 信令与文件 =====

// 文字为小请求，等待对方响应的上限；超时后放弃该节点，不影响其他节点广播
const TEXT_REQUEST_TIMEOUT_MS = 10000

/**
 * 以 GET 请求向对端发送文字，查询参数携带发送方名称与正文。
 * 请求头带当前分钟密钥，非 200 或超时以 reject 结束；由 transfer-ipc 的文字发送处理器调用。
 * @param {string} secret 对方密钥
 * @param {string} baseUrl 对方地址
 * @param {object} params 查询参数，含 name 与 data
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
                // 在响应结束时判定状态码，保证错误只走 reject 一条路径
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
        req.setTimeout(TEXT_REQUEST_TIMEOUT_MS, () => {
            req.destroy()
            reject(new Error(`等待对方响应超时（${TEXT_REQUEST_TIMEOUT_MS / 1000} 秒）`))
        })
    })
}

/**
 * 以 PUT 请求向对端发送 offer 或 answer 信令，并在请求头附带本机密钥与端口。
 * 由 rtc-ipc 的查看屏幕请求与响应处理器调用，非 200 或超时以 reject 结束。
 * @param {string} secret 对方密钥
 * @param {string} url 对方地址
 * @param {'offer'|'answer'} type 信令类型
 * @param {object} payload 信令数据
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
 * 以 multipart/form-data 流式上传本地文件，附加字段一并提交。
 * 由 transfer-ipc 的文件发送处理器调用；所有失败路径统一经 finish 收尾，
 * 通过进度看门狗判定零进度超时。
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
        let fileSize = 0
        try { fileSize = fs.statSync(filePath).size } catch { /* 取不到大小时交由文件流报错 */ }

        // 单一收尾入口：任何失败路径都先停掉文件流、丢弃看门狗再结束请求，避免写入已关闭的连接。
        let req = null
        let stream = null
        let settled = false
        let uploaded = 0            // 累计推送字节数，含 multipart 头尾
        let lastProgressAt = Date.now()
        let stallTimer = null

        // 进度看门狗：每次字节推进刷新计时基准，仅长时间零进度判超时
        const armStallWatch = () => {
            if (stallTimer) clearInterval(stallTimer)
            stallTimer = setInterval(() => {
                if (settled) return
                if (Date.now() - lastProgressAt >= UPLOAD_STALL_MS) {
                    finish(new Error(`文件上传超时：连续 10 分钟无传输进度（已发送 ${formatBytes(uploaded)}）`))
                }
            }, UPLOAD_CHECK_MS)
            // 取消看门狗对退出的阻塞，连接句柄本身即可维持进程活跃
            if (stallTimer && typeof stallTimer.unref === 'function') stallTimer.unref()
        }
        const noteProgress = (bytes) => {
            uploaded += bytes
            lastProgressAt = Date.now()
        }

        const stopStream = () => {
            if (!stream) return
            const s = stream
            stream = null
            try { s.unpipe(req) } catch { /* 流已关闭时忽略 */ }
            try { s.destroy() } catch { /* 流已关闭时忽略 */ }
        }

        const friendly = err => {
            if (!err) return new Error('未知传输错误')
            if (err instanceof Error &&
                (err.code === 'EPIPE' || err.code === 'ECONNRESET' ||
                 err.code === 'ERR_STREAM_DESTROYED' || /EPIPE|ECONNRESET/.test(err.message))) {
                return new Error('连接被对方中断：对方可能已关闭程序或网络断开')
            }
            return err instanceof Error ? err : new Error(String(err))
        }

        const finish = (err, result) => {
            if (settled) return
            settled = true
            if (stallTimer) {
                clearInterval(stallTimer)
                stallTimer = null
            }
            stopStream()
            if (err) {
                const wrapped = friendly(err)
                if (req) { try { req.destroy() } catch { /* 已关闭时忽略 */ } }
                reject(wrapped)
            } else {
                resolve(result)
            }
        }

        req = http.request({
            ...options,
            port: options.port || 80,
            method: 'POST',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Mwfh-Secret': md5('Hua' + secret + timeKey(new Date()))
            }
        }, res => {
            // 收到响应即停止推送文件体：服务端已结束接收，继续写入只会被中断。
            stopStream()
            let raw = ''
            res.setEncoding('utf8')
            res.on('data', chunk => raw += chunk)
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    let msg = ''
                    try { msg = (JSON.parse(raw) || {}).msg || '' } catch { /* 响应不是 JSON 时忽略解析 */ }
                    finish(new Error('文件传输错误：' + res.statusCode + (msg ? `（${msg}）` : '')))
                    return
                }
                try { finish(null, JSON.parse(raw)) }
                catch { finish(null, raw) }
            })
            res.on('aborted', () => finish(new Error('连接被对方中断：响应未完成')))
            res.on('close', () => finish(new Error('连接被对方中断：响应未完成')))
        })

        req.on('error', err => finish(err))
        req.on('close', () => finish(new Error('连接被对方中断：请求未完成')))

        // 启用进度看门狗：只要持续有字节推进，慢速大文件就不会被判超时
        armStallWatch()
        req.on('drain', () => noteProgress(0))   // socket 恢复可写说明对端仍在消费，刷新计时基准

        try {
            Object.entries(extraFields).forEach(([k, v]) => {
                const head = `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${String(v)}\r\n`
                noteProgress(Buffer.byteLength(head))
                req.write(head)
            })

            const fileHead = `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${encodeURIComponent(fileName)}"\r\nContent-Type: application/octet-stream\r\n\r\n`
            noteProgress(Buffer.byteLength(fileHead))
            req.write(fileHead)

            stream = fs.createReadStream(filePath)
            stream.on('error', err => finish(new Error('读取文件失败：' + err.message)))
            // 每个数据块到达都刷新计时基准，只对真正停滞的传输判超时
            stream.on('data', chunk => noteProgress(chunk.length))
            stream.pipe(req, {end: false})
            // 以 req.end 写入 multipart 尾部，确保排在所有 pipe 数据之后
            stream.on('end', () => {
                if (settled) return
                noteProgress(0)
                try { req.end(`\r\n--${boundary}--\r\n`) }
                catch (err) { finish(err) }
            })
        } catch (err) {
            finish(err)
        }
    })
}

/**
 * 流式接收 multipart/form-data 并直接落盘，内存占用与文件大小无关。
 * 状态机在 part-head（读头部）与 part-body（写文件或读字段）之间切换直至结束边界。
 * 跨 chunk 的边界通过保留 delim.length-1 字节与下一段拼接后判定。
 * 由服务端 POST 分支调用，返回文件名、路径、大小与附加字段。
 * @param {http.IncomingMessage} req 上传请求
 * @param {string} saveDir 文件保存目录
 */
function savePostFile(req, saveDir) {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(saveDir)) fs.mkdirSync(saveDir, {recursive: true})

        const ct = req.headers['content-type'] || ''
        const m = ct.match(/boundary=(.+)$/)
        if (!m) return reject(new Error('请求格式错误，非文件上传请求'))
        const boundary = Buffer.from('--' + m[1].trim())
        // 分隔符由 CRLF 加边界组成，末尾再加 -- 表示请求结束
        const delim = Buffer.concat([Buffer.from('\r\n'), boundary])

        const fields = {}
        let fileResult = null
        let writeStream = null
        let carry = Buffer.alloc(0)       // 跨 chunk 暂存的未处理字节
        let phase = 'head'                // 当前解析阶段：head / body / done
        let headerBuf = Buffer.alloc(0)
        let pendingName = null
        let pendingFile = null
        let bodyBuf = Buffer.alloc(0)     // 仅用于普通字段值，文件内容直接写盘
        let settled = false
        let writeQueue = Promise.resolve()

        const fail = err => {
            if (settled) return
            settled = true
            // 失败后继续消费请求体，让发送端能收到带原因的 500 响应而非连接重置。
            try { req.resume() } catch { /* 请求已结束时忽略 */ }
            if (writeStream) {
                try { writeStream.destroy() } catch { /* 已关闭时忽略 */ }
                writeStream = null
            }
            reject(err)
        }

        /** 把文件片段串行写入磁盘，避免写入背压期间丢数据 */
        const writeChunk = buf => {
            if (!buf.length || !writeStream) return
            writeQueue = writeQueue.then(() => new Promise((done) => {
                if (settled) return done()
                writeStream.write(buf, err => {
                    // 写盘失败必须就地调用 fail 收尾，避免写队列产生未捕获的拒绝。
                    if (err) fail(err)
                    done()
                })
            }))
        }

        const openFile = (fileName, filePath) => {
            writeStream = fs.createWriteStream(filePath)
            writeStream.on('error', fail)
            fileResult = {fileName, filePath, size: 0}
        }

        /** 消费暂存数据：head 阶段定位头部结束标记，body 阶段定位边界分隔符 */
        const consume = () => {
            while (!settled && phase !== 'done') {
                if (phase === 'head') {
                    const end = carry.indexOf('\r\n\r\n')
                    if (end === -1) {
                        // 头部超过 64KB 视为畸形请求，中止解析以防无限缓存
                        if (carry.length > 65536) return fail(new Error('请求头过大'))
                        return
                    }
                    headerBuf = Buffer.concat([headerBuf, carry.slice(0, end)])
                    carry = carry.slice(end + 4)
                    const headerStr = headerBuf.toString()
                    headerBuf = Buffer.alloc(0)
                    const nameM = headerStr.match(/name="([^"]+)"/)
                    const fileM = headerStr.match(/filename="([^"]+)"/)
                    pendingName = nameM ? nameM[1] : null
                    if (fileM) {
                        // 仅取文件名写入保存目录，阻断路径穿越
                        const fileName = path.basename(decodeURIComponent(fileM[1]))
                        openFile(fileName, path.join(saveDir, fileName))
                        pendingFile = fileName
                    } else {
                        pendingFile = null
                        bodyBuf = Buffer.alloc(0)
                    }
                    phase = 'body'
                } else {
                    const idx = carry.indexOf(delim)
                    if (idx === -1) {
                        // 尾部保留 delim.length-1 字节，供跨 chunk 的边界拼接
                        const keep = delim.length - 1
                        const flushLen = Math.max(0, carry.length - keep)
                        if (flushLen > 0) {
                            const piece = carry.slice(0, flushLen)
                            if (pendingFile) {
                                fileResult.size += piece.length
                                writeChunk(piece)
                            } else if (pendingName) {
                                bodyBuf = Buffer.concat([bodyBuf, piece])
                            }
                            carry = carry.slice(flushLen)
                        }
                        return
                    }
                    // 分隔符前的数据属于当前 part
                    if (idx > 0) {
                        const piece = carry.slice(0, idx)
                        if (pendingFile) {
                            fileResult.size += piece.length
                            writeChunk(piece)
                        } else if (pendingName) {
                            bodyBuf = Buffer.concat([bodyBuf, piece])
                        }
                    }
                    const after = carry.slice(idx + delim.length)
                    if (pendingFile) {
                        pendingFile = null
                    } else if (pendingName) {
                        fields[pendingName] = bodyBuf.toString('utf8').trim()
                        pendingName = null
                    }
                    // 分隔符之后为 -- 时表示请求结束，否则继续解析下一个 part
                    if (after.slice(0, 2).toString() === '--') {
                        phase = 'done'
                        return
                    }
                    carry = after.slice(2)   // 跳过分隔符后的 CRLF
                    phase = 'head'
                }
            }
        }

        req.on('data', chunk => {
            if (settled) return
            try {
                carry = Buffer.concat([carry, chunk])
                consume()
            } catch (err) { fail(err) }
        })
        req.on('end', () => {
            if (settled) return
            try {
                // 结束时等待写队列排空再 resolve，异常截断则对已写入内容兜底收尾
                if (!fileResult) return fail(new Error('未解析到上传文件'))
                const done = () => {
                    if (settled) return
                    settled = true
                    resolve({...fileResult, fields})
                }
                const close = () => {
                    try {
                        if (writeStream) writeStream.end(done)
                        else done()
                    } catch (err) { fail(err) }
                }
                writeQueue.then(close, fail)
            } catch (err) { fail(err) }
        })
        req.on('error', fail)
        req.on('aborted', () => fail(new Error('文件接收被中断')))
    })
}

// ===== 生命周期：服务启动、重启与超时配置 =====

// 关闭整体请求超时，文件传输的超时判定交给上传进度看门狗。
server.requestTimeout = 0
server.headersTimeout = 120000   // 请求头读取上限 2 分钟，防止慢速头攻击

server.on('error', err => {
    logger.error('HTTP', '传输服务无法正常工作，请检查端口是否被占用', err)
})

function listen(port) {
    server.listen(port)
}

/** 按 ctx.args.port 启动传输服务；已在监听时先 close 再 listen，确保端口释放完成 */
function start() {
    const port = ctx.args.port ? Number(ctx.args.port) : 5216
    if (!ctx.args.port) ctx.args.port = port

    if (server.listening) {
        server.close(err => {
            if (err) {
                logger.error('HTTP', '传输服务重启失败，新设置暂未生效', err)
                return
            }
            listen(port)
        })
    } else {
        listen(port)
    }
}

module.exports = {start, sendGet, sendPostFile, sendPutRtc, server}
