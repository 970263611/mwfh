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
const {formatBytes} = require('./utils')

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

/**
 * 上传超时保护：不用固定 socket 空闲超时。
 * Node 的 req.setTimeout 计时器在大文件背压、服务端写盘等待期间可能误判，
 * 几百兆文件持续在传却因"看起来空闲"被掐断。改为进度看门狗：
 * 每 UPLOAD_CHECK_MS 检查一次，只有连续 UPLOAD_STALL_MS 无任何字节推进才判失败。
 * 持续慢速传输（哪怕几十 KB/s）永远不超时。
 */
const UPLOAD_STALL_MS = 10 * 60 * 1000   // 连续 10 分钟零进度才判超时
const UPLOAD_CHECK_MS = 30 * 1000        // 每 30 秒检查一次进度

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
        const from = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '未知来源'
        const started = Date.now()
        logger.info('HTTP', `开始接收文件（来自 ${from}）`)
        savePostFile(req, ctx.db.data.saveFolderPath).then(result => {
            // 保留文案前缀，渲染层据此显示"打开位置"按钮
            logger.success(result.fields.name || 'HTTP', `接收到新文件：${result.fields.fileName}`)
            logger.info('HTTP', `文件接收完成 [${result.fields.fileName}]（${formatBytes(result.size)}，耗时 ${Date.now() - started}ms）`)
            res.end(JSON.stringify({code: 200}))
        }).catch(err => {
            logger.error('HTTP', '文件接收失败', err)
            // 解析过程中可能已部分写出响应头，重复 writeHead 会抛错并让连接直接断开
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
        let fileSize = 0
        try { fileSize = fs.statSync(filePath).size } catch { /* 交给 createReadStream 报错 */ }

        // 单一收尾入口：任何失败路径都先停掉文件流再结束请求。
        // 旧实现只 reject，文件流仍继续 pipe 写入已关闭的 socket，日志里就是 write EPIPE。
        let req = null
        let stream = null
        let settled = false
        let uploaded = 0            // 已推送字节数（含 multipart 头尾）
        let lastProgressAt = Date.now()
        let stallTimer = null

        // 进度看门狗：有字节推进就重置计时基准，只有长时间零进度才判超时。
        const armStallWatch = () => {
            if (stallTimer) clearInterval(stallTimer)
            stallTimer = setInterval(() => {
                if (settled) return
                if (Date.now() - lastProgressAt >= UPLOAD_STALL_MS) {
                    finish(new Error(`文件上传超时：连续 10 分钟无传输进度（已发送 ${formatBytes(uploaded)}）`))
                }
            }, UPLOAD_CHECK_MS)
            // 看门狗不能阻止进程退出；活跃连接本身持有 socket 句柄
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
            try { s.unpipe(req) } catch { /* 流可能已关闭 */ }
            try { s.destroy() } catch { /* 流可能已关闭 */ }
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
                if (req) { try { req.destroy() } catch { /* 已关闭 */ } }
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
            // 服务端已给出响应：无论 200 还是错误，都不该继续推送文件体。
            // 大文件场景服务端提前失败时 socket 会被 RST，继续 write 必然 EPIPE。
            stopStream()
            let raw = ''
            res.setEncoding('utf8')
            res.on('data', chunk => raw += chunk)
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    let msg = ''
                    try { msg = (JSON.parse(raw) || {}).msg || '' } catch { /* 非 JSON 响应 */ }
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

        // 用进度看门狗替代固定 socket 空闲超时：大文件持续在传就不会被掐断。
        armStallWatch()
        req.on('drain', () => noteProgress(0))   // socket 可写 = 对端在消费，续期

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
            // 每个数据块推进都续期：慢速持续传输不判超时，真正卡死才超时。
            stream.on('data', chunk => noteProgress(chunk.length))
            stream.pipe(req, {end: false})
            // req.end(data) 把尾部作为最后一块数据写入，严格排在所有 pipe 数据之后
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
 * 流式接收 multipart/form-data 并落盘（几百兆文件不进内存）
 *
 * 状态机：part-head（读头部）→ part-body（写文件/读字段）→ 回到 part-head。
 * 边界 delimiter 可能跨 chunk，尾部保留 delim.length-1 字节与下一段拼接后再判。
 * 文件体用 createWriteStream 边收边写，内存占用恒定。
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
        // 字段间分隔符是 \r\n--boundary，文件体以 \r\n--boundary-- 收尾
        const delim = Buffer.concat([Buffer.from('\r\n'), boundary])

        const fields = {}
        let fileResult = null
        let writeStream = null
        let carry = Buffer.alloc(0)       // 跨 chunk 残留字节
        let phase = 'head'                // head | body | done
        let headerBuf = Buffer.alloc(0)
        let pendingName = null
        let pendingFile = null
        let bodyBuf = Buffer.alloc(0)     // 仅字段值用，文件直接写盘
        let settled = false
        let writeQueue = Promise.resolve()

        const fail = err => {
            if (settled) return
            settled = true
            // 必须继续消费剩余请求体：pause 会让数据堆在 socket 里，
            // Node 在响应结束后直接 RST 连接，发送端只看到 write EPIPE
            // 而收不到带原因的 500 响应。
            try { req.resume() } catch { /* 请求可能已结束 */ }
            if (writeStream) {
                try { writeStream.destroy() } catch { /* 已关闭 */ }
                writeStream = null
            }
            reject(err)
        }

        /** 串行写盘，避免 write 返回 false 后丢数据 */
        const writeChunk = buf => {
            if (!buf.length || !writeStream) return
            writeQueue = writeQueue.then(() => new Promise((done) => {
                if (settled) return done()
                writeStream.write(buf, err => {
                    // 写盘失败必须就地收尾：让 writeQueue 变成无人接管的 rejected Promise
                    // 会产生未捕获异常，主进程崩溃后对端只看到 write EPIPE。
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

        /** 读一段数据：head 找 \r\n\r\n，body 找 delim */
        const consume = () => {
            while (!settled && phase !== 'done') {
                if (phase === 'head') {
                    const end = carry.indexOf('\r\n\r\n')
                    if (end === -1) {
                        // 头部理论上很短，超过 64KB 视为畸形请求，防止无限缓存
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
                        // 只取文件名，阻断 ../ 路径穿越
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
                        // 尾部保留 delim.length-1 字节，边界可能被 chunk 切断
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
                    // 边界前的内容属于当前 part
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
                    // 边界后是 "--"（结束）或 "\r\n"（下一个 part）
                    if (after.slice(0, 2).toString() === '--') {
                        phase = 'done'
                        return
                    }
                    carry = after.slice(2)   // 跳过 \r\n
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
                // 正常请求以 --boundary-- 结束（phase=done）；异常截断时兜底收尾已写内容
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

// ========== 生命周期 ==========

// Node 18+ 默认 requestTimeout=300000（5 分钟），大文件传不完就回 408 并断连。
// 设为 0 关闭整体请求超时，改用客户端 socket 空闲超时保护，避免误伤几百兆文件。
server.requestTimeout = 0
server.headersTimeout = 120000   // 请求头 2 分钟足够，防慢速头攻击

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

module.exports = {start, sendGet, sendPostFile, sendPutRtc, server}
