'use strict'

// 三端无光标屏幕采集：抓取不含系统光标的屏幕帧，推给渲染进程编码为视频轨。
// macOS 用 ScreenCaptureKit helper，Windows 用 GDI BitBlt，Linux 用 X11 XGetImage。
// 三者都不绘制系统光标，因此被控端可见光标不会在画面里形成第二个指针。

const path = require('node:path')
const fs = require('node:fs')
const {spawn} = require('node:child_process')
const logger = require('../core/logger')

const FRAME_SEP = Buffer.from('--mwfhframe\r\nContent-Type: image/jpeg\r\nContent-Length: ')
const HEADER_END = Buffer.from('\r\n\r\n')
const FRAME_END = Buffer.from('\r\n')

let child = null
let starting = null
let timer = null
let localCapture = null
let lastError = null
let frameSink = null
let buf = Buffer.alloc(0)

// 黑屏排查日志标记：两端按这个关键字过滤即可定位采集/回退链路。
const VIDEO_DEBUG_TAG = '[VIDEO-DEBUG 2026-12-03-1404]'
let frameEmitCount = 0
let lastFrameLogAt = 0

function helperPath() {
    const candidates = [
        path.join(__dirname, '../../native/macos/screen-capture'),
        path.join(process.resourcesPath || '', 'native/macos/screen-capture')
    ]
    for (const p of candidates) {
        try { if (p && fs.existsSync(p)) return p } catch (e) { /* 路径不存在 */ }
    }
    return null
}

function extractFrames(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    const frames = []
    while (true) {
        const sep = buf.indexOf(FRAME_SEP)
        if (sep < 0) { buf = Buffer.alloc(0); return frames }
        const headerStart = sep + FRAME_SEP.length
        const headerEnd = buf.indexOf(HEADER_END, headerStart)
        if (headerEnd < 0) return frames
        const len = parseInt(buf.slice(headerStart, headerEnd).toString(), 10)
        if (!Number.isFinite(len) || len <= 0) { buf = buf.slice(headerEnd + 4); continue }
        const dataStart = headerEnd + 4
        const dataEnd = dataStart + len
        if (buf.length < dataEnd + FRAME_END.length) return frames
        frames.push(buf.slice(dataStart, dataEnd))
        buf = buf.slice(dataEnd + FRAME_END.length)
    }
}

function setFrameSink(fn) {
    frameSink = typeof fn === 'function' ? fn : null
}

let healthSink = null

/**
 * 注册采集健康状态回调：连续全黑帧时通知（云桌面/虚拟显卡/受保护内容
 * 会挡住 GDI 抓屏，BitBlt 却"成功"返回黑帧，渲染层据此回退系统采集）。
 */
function setHealthSink(fn) {
    healthSink = typeof fn === 'function' ? fn : null
}

function emitHealth(kind) {
    logger.info('SCREEN', `${VIDEO_DEBUG_TAG} 健康状态产生：${kind}`)
    if (!healthSink) {
        logger.warn('SCREEN', `${VIDEO_DEBUG_TAG} 健康状态 ${kind} 无接收方`)
        return
    }
    try { healthSink(kind) } catch (e) {
        logger.error('SCREEN', `${VIDEO_DEBUG_TAG} 健康回调异常：${e.message}`)
    }
}

// 全黑判定：BGRA 每 16 像素抽 1 点，只看 BGR 三通道（alpha 位未定义），
// 最多 4096 个采样点，单帧开销微秒级
function looksAllBlack(pixels, width, height) {
    const total = width * height
    const step = Math.max(1, Math.floor(total / 4096))
    for (let i = 0; i < total; i += step) {
        const o = i * 4
        if (pixels[o] > 6 || pixels[o + 1] > 6 || pixels[o + 2] > 6) return false
    }
    return true
}

function emitFrame(frame) {
    if (!frameSink || !frame || !frame.length) {
        logger.warn('SCREEN', `${VIDEO_DEBUG_TAG} 推帧丢弃：sink=${!!frameSink}，bytes=${frame ? frame.length : 0}`)
        return
    }
    frameEmitCount++
    const now = Date.now()
    if (frameEmitCount <= 3 || now - lastFrameLogAt >= 5000) {
        lastFrameLogAt = now
        logger.info('SCREEN', `${VIDEO_DEBUG_TAG} 主进程推帧 #${frameEmitCount} bytes=${frame.length}`)
    }
    try { frameSink(frame) } catch (e) {
        logger.error('SCREEN', `${VIDEO_DEBUG_TAG} 推帧回调异常：${e.message}`)
    }
}

// 把 BGRA 像素编码为 JPEG，返回 Buffer
function encodeJPEG(pixels, width, height) {
    const {nativeImage} = require('electron')
    return nativeImage.createFromBitmap(pixels, {width, height}).toJPEG(75)
}

// Windows：用 GDI 从屏幕 DC 抓像素。BitBlt 不含光标，光标是独立叠加层。
function createWindowsCapture(koffi) {
    const user32 = koffi.load('user32.dll')
    const gdi32 = koffi.load('gdi32.dll')
    const GetDC = user32.func('void* GetDC(void* hwnd)')
    const ReleaseDC = user32.func('int ReleaseDC(void* hwnd, void* hdc)')
    const GetSystemMetrics = user32.func('int GetSystemMetrics(int index)')
    // 系统右键菜单、托盘菜单、tooltip 都属于 layered window，
    // 纯 SRCCOPY 按 GDI 规则不抓它们，主控端看到的画面停在菜单弹出前，
    // 后续点击全打在看不见的菜单上，表现为"右键后卡死"。
    // #32768 是 Windows 菜单窗口类；仅在可见菜单存在时叠加 CAPTUREBLT，
    // 平时仍用纯 SRCCOPY，保证源头无光标。
    const FindWindowA = user32.func('void* FindWindowA(char* className, char* windowName)')
    const IsWindowVisible = user32.func('bool IsWindowVisible(void* hwnd)')
    const CreateCompatibleDC = gdi32.func('void* CreateCompatibleDC(void* hdc)')
    const CreateCompatibleBitmap = gdi32.func('void* CreateCompatibleBitmap(void* hdc, int w, int h)')
    const SelectObject = gdi32.func('void* SelectObject(void* hdc, void* obj)')
    const BitBlt = gdi32.func('bool BitBlt(void* dst, int x, int y, int w, int h, void* src, int sx, int sy, uint32 op)')
    const GetDIBits = gdi32.func('int GetDIBits(void* hdc, void* bmp, uint start, uint lines, void* bits, void* info, uint usage)')
    const DeleteObject = gdi32.func('bool DeleteObject(void* obj)')
    const DeleteDC = gdi32.func('bool DeleteDC(void* hdc)')

    const SRCCOPY = 0x00CC0020
    const CAPTUREBLT = 0x40000000
    const width = Math.max(1, GetSystemMetrics(0))
    const height = Math.max(1, GetSystemMetrics(1))
    const screenDC = GetDC(null)
    const memDC = CreateCompatibleDC(screenDC)
    const bitmap = CreateCompatibleBitmap(screenDC, width, height)
    const oldBitmap = SelectObject(memDC, bitmap)
    const pixels = Buffer.alloc(width * height * 4)
    let grabFails = 0
    let lastGrabFailLogAt = 0

    const bmi = Buffer.alloc(40)
    bmi.writeUInt32LE(40, 0)
    bmi.writeInt32LE(width, 4)
    bmi.writeInt32LE(-height, 8)
    bmi.writeUInt16LE(1, 12)
    bmi.writeUInt16LE(32, 14)
    bmi.writeUInt32LE(0, 16)
    bmi.writeUInt32LE(width * height * 4, 20)

    return {
        width,
        height,
        grab() {
            // 菜单可见时叠加 CAPTUREBLT 抓 layered window；平时保持纯 SRCCOPY 源头无光标。
            // FindWindowA 失败返回 0，IsWindowVisible 对 0 句柄返回 false，按无菜单处理。
            let op = SRCCOPY
            try {
                const menu = FindWindowA('#32768', null)
                if (menu && IsWindowVisible(menu)) op = SRCCOPY | CAPTUREBLT
            } catch (e) { /* 菜单探测失败按无菜单抓屏 */ }
            const bltOk = BitBlt(memDC, 0, 0, width, height, screenDC, 0, 0, op)
            const lines = GetDIBits(memDC, bitmap, 0, height, pixels, bmi, 0)
            if (!bltOk || lines !== height) {
                // 抓屏失败返回 null：本帧跳过，渲染层收不到帧会走回退采集
                grabFails++
                const now = Date.now()
                if (now - lastGrabFailLogAt >= 3000) {
                    lastGrabFailLogAt = now
                    logger.warn('SCREEN', `抓屏调用失败（BitBlt=${bltOk ? 1 : 0}，GetDIBits=${lines}/${height}，累计 ${grabFails} 次）`)
                }
                return null
            }
            return pixels
        },
        close() {
            SelectObject(memDC, oldBitmap)
            DeleteObject(bitmap)
            DeleteDC(memDC)
            ReleaseDC(null, screenDC)
        }
    }
}

// Linux：用 XGetImage 抓 root 窗口像素。光标是独立 sprite，不在像素里。
function createLinuxCapture(koffi) {
    const x11 = koffi.load('libX11.so.6')
    const XOpenDisplay = x11.func('void* XOpenDisplay(char* name)')
    const XCloseDisplay = x11.func('int XCloseDisplay(void* display)')
    const XDefaultScreen = x11.func('int XDefaultScreen(void* display)')
    const XDisplayWidth = x11.func('int XDisplayWidth(void* display, int screen)')
    const XDisplayHeight = x11.func('int XDisplayHeight(void* display, int screen)')
    const XDefaultRootWindow = x11.func('uintptr_t XDefaultRootWindow(void* display)')
    const XGetImage = x11.func('void* XGetImage(void* display, uintptr_t drawable, int x, int y, uint w, uint h, uintptr_t mask, int format)')
    const XDestroyImage = x11.func('int XDestroyImage(void* image)')

    const display = XOpenDisplay(null)
    if (!display) throw new Error('无法打开 X11 显示')
    const screen = XDefaultScreen(display)
    const width = Math.max(1, XDisplayWidth(display, screen))
    const height = Math.max(1, XDisplayHeight(display, screen))
    const root = XDefaultRootWindow(display)
    const ZPixmap = 2
    const AllPlanes = 0xffffffff

    return {
        width,
        height,
        grab() {
            const image = XGetImage(display, root, 0, 0, width, height, AllPlanes, ZPixmap)
            if (!image) return null
            // XImage 布局（64 位）：data@16 bytesPerLine@44 depth@40
            const dataPtr = koffi.decode(image, 16, 'void*')
            const bytesPerLine = koffi.decode(image, 44, 'int32')
            const depth = koffi.decode(image, 40, 'int32')
            const src = Buffer.from(koffi.view(dataPtr, bytesPerLine * height))
            const pixels = Buffer.alloc(width * height * 4)
            const bpp = depth > 24 ? 4 : 3
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const si = y * bytesPerLine + x * bpp
                    const di = (y * width + x) * 4
                    pixels[di] = src[si + 2]
                    pixels[di + 1] = src[si + 1]
                    pixels[di + 2] = src[si]
                    pixels[di + 3] = 255
                }
            }
            XDestroyImage(image)
            return pixels
        },
        close() {
            XCloseDisplay(display)
        }
    }
}

// 创建当前平台的本地抓屏器
function createLocalCapture() {
    const koffi = require('koffi')
    if (process.platform === 'win32') return createWindowsCapture(koffi)
    if (process.platform === 'linux') return createLinuxCapture(koffi)
    return null
}

// 启动本地抓屏定时器，按 fps 推帧
function startLocal(fps) {
    if (localCapture) return Promise.resolve(true)
    try {
        localCapture = createLocalCapture()
    } catch (err) {
        lastError = err.message
        logger.error('SCREEN', '本地无光标采集初始化失败：' + err.message)
        return Promise.resolve(false)
    }
    if (!localCapture) return Promise.resolve(false)
    const interval = Math.max(1, Math.round(1000 / fps))
    // 上一帧像素缓存：健康画面静止跳帧，不编码不推帧，降低主进程 CPU。
    // 4K 全帧 BGRA→JPEG 编码在主进程约 10ms 且与 SendInput 同进程，
    // 静止期（远控的大多数时间）跳帧可显著降低键鼠注入延迟；
    // Buffer.equals 走 memcmp，4K 全帧对比仅数毫秒，远低于编码开销。
    // 黑帧不参与跳帧：云桌面/虚拟显卡下 BitBlt 成功但输出全黑，
    // 若把连续黑帧当成"静止画面"吞掉，canvas.captureStream 没有新帧，
    // 画面就是黑屏。黑帧照常推给渲染层，健康判定据此触发系统采集回退。
    let lastPixels = null
    let lastWasBlack = false
    let blackStreak = 0
    let lastBlackWarnAt = 0
    let grabCount = 0
    let lastGrabLogAt = 0
    // 启动健康判定：前 10 帧全黑即判 GDI 被挡（云桌面/虚拟显卡），
    // 任一帧有内容即判健康；后续由健康画面转黑时，连续半秒黑帧再次通知。
    let probeFrames = 0
    let probeBlack = 0
    let healthVerdict = ''
    const blackRuntimeThreshold = Math.max(3, Math.round(fps / 2))
    timer = setInterval(() => {
        try {
            const pixels = localCapture.grab()
            grabCount++
            if (!pixels) {
                logger.warn('SCREEN', `${VIDEO_DEBUG_TAG} 抓屏 #${grabCount} 返回空帧`)
                return
            }
            const isBlack = looksAllBlack(pixels, localCapture.width, localCapture.height)
            const sameAsLast = lastPixels ? pixels.equals(lastPixels) : false
            let emitted = false
            if (isBlack) {
                blackStreak++
                probeFrames++
                probeBlack++
                const startupBlack = healthVerdict === '' && probeFrames >= 10 && probeBlack === probeFrames
                const runtimeBlack = healthVerdict !== 'black-frames' && blackStreak >= blackRuntimeThreshold
                if (healthVerdict !== 'black-frames' && (startupBlack || runtimeBlack)) {
                    healthVerdict = 'black-frames'
                    logger.warn('SCREEN', `${VIDEO_DEBUG_TAG} 抓屏输出全黑（连续 ${blackStreak} 帧，` +
                        `启动探测=${startupBlack ? 1 : 0}，运行期转黑=${runtimeBlack ? 1 : 0}）：` +
                        '云桌面/虚拟显卡或受保护内容可能阻止 GDI 采集，改走系统采集')
                    emitHealth('black-frames')
                }
                const now = Date.now()
                if (blackStreak >= fps && now - lastBlackWarnAt >= 10000) {
                    lastBlackWarnAt = now
                    logger.warn('SCREEN', `${VIDEO_DEBUG_TAG} 抓屏输出全黑（连续 ${blackStreak} 帧）：` +
                        '远端画面可能是黑屏，检查云桌面显示协议或虚拟显卡')
                }
            } else {
                blackStreak = 0
                probeFrames++
                if (healthVerdict !== 'ok') {
                    healthVerdict = 'ok'
                    if (probeBlack > 0) {
                        logger.info('SCREEN', `${VIDEO_DEBUG_TAG} 抓屏恢复有内容输出（前序黑帧 ${probeBlack} 帧），继续走无光标 GDI 采集`)
                    }
                    emitHealth('ok')
                }
            }
            // 只有前后两帧都是健康画面且像素相同才跳帧；黑帧永远推送。
            const skip = lastPixels && !isBlack && !lastWasBlack && sameAsLast
            if (!skip) {
                lastPixels = pixels
                lastWasBlack = isBlack
                emitted = true
                emitFrame(encodeJPEG(pixels, localCapture.width, localCapture.height))
            }
            const nowLog = Date.now()
            if (grabCount <= 12 || nowLog - lastGrabLogAt >= 5000) {
                lastGrabLogAt = nowLog
                logger.info('SCREEN', `${VIDEO_DEBUG_TAG} 抓屏 #${grabCount} ${localCapture.width}x${localCapture.height}` +
                    ` black=${isBlack ? 1 : 0} same=${sameAsLast ? 1 : 0} emit=${emitted ? 1 : 0}` +
                    ` streak=${blackStreak} health=${healthVerdict || '-'}`)
            }
        } catch (err) {
            lastError = err.message
            logger.error('SCREEN', `${VIDEO_DEBUG_TAG} 抓屏循环异常：${err.message}`)
        }
    }, interval)
    logger.info('SCREEN', `${VIDEO_DEBUG_TAG} 本地无光标采集启动：platform=${process.platform}` +
        ` fps=${fps} interval=${interval}ms size=${localCapture.width}x${localCapture.height}` +
        ` frameSink=${!!frameSink} healthSink=${!!healthSink} blackThreshold=${blackRuntimeThreshold}` +
        (process.platform === 'win32' ? ' menu=CAPTUREBLT-v2' : ''))
    return Promise.resolve(true)
}

// 启动 macOS ScreenCaptureKit helper
function startHelper(fps) {
    const bin = helperPath()
    if (!bin) {
        lastError = '未找到原生采集 helper'
        return Promise.resolve(false)
    }
    starting = new Promise((resolve) => {
        let settled = false
        const finish = (ok) => {
            if (settled) return
            settled = true
            starting = null
            if (!ok) logger.error('SCREEN', '原生无光标采集不可用：' + (lastError || '未知原因'))
            else logger.info('SCREEN', '原生无光标采集已启动（ScreenCaptureKit showsCursor=false）')
            resolve(ok)
        }
        try {
            child = spawn(bin, [String(fps)], {stdio: ['ignore', 'pipe', 'pipe']})
            child.on('error', (err) => {
                lastError = err.message
                logger.error('SCREEN', '原生采集 helper 启动失败', err)
                finish(false)
            })
            child.stdout.on('data', (chunk) => {
                for (const frame of extractFrames(chunk)) emitFrame(frame)
            })
            child.stderr.on('data', (data) => {
                const text = data.toString().trim()
                if (text.startsWith('READY')) finish(true)
                else if (text.startsWith('ERROR') || text.startsWith('NO_DISPLAY')) {
                    lastError = text
                    logger.error('SCREEN', '原生采集无法启动：' + text)
                    finish(false)
                }
            })
            child.on('exit', () => { child = null })
        } catch (err) {
            lastError = err.message
            finish(false)
        }
        setTimeout(() => {
            if (!settled) {
                lastError = '原生采集启动超时'
                logger.warn('SCREEN', lastError)
                finish(false)
            }
        }, 8000)
    })
    return starting
}

function start(fps = 30) {
    if (running()) return Promise.resolve(true)
    if (starting) return starting
    lastError = null
    if (process.platform === 'darwin') return startHelper(fps)
    return startLocal(fps)
}

function stop() {
    if (child) {
        try { child.kill('SIGTERM') } catch (e) { /* 已退出 */ }
        child = null
    }
    if (timer) {
        clearInterval(timer)
        timer = null
    }
    if (localCapture) {
        try { localCapture.close() } catch (e) { /* 已关闭 */ }
        localCapture = null
    }
    buf = Buffer.alloc(0)
    lastError = null
    logger.info('SCREEN', `${VIDEO_DEBUG_TAG} 采集已停止，累计推帧 ${frameEmitCount}`)
    frameEmitCount = 0
    lastFrameLogAt = 0
}

function available() {
    if (process.platform === 'darwin') return !!helperPath()
    return process.platform === 'win32' || process.platform === 'linux'
}

function getError() { return lastError }
function running() { return !!(child && !child.killed) || !!timer }

module.exports = {start, stop, available, getError, running, setFrameSink, setHealthSink}
