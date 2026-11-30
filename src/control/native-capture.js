'use strict'

/**
 * macOS 原生无光标屏幕采集：启动 ScreenCaptureKit helper，把它的 JPEG 帧流
 * 逐帧推给渲染进程，渲染进程用 canvas 绘制 + captureStream() 生成视频轨给 WebRTC。
 *
 * getDisplayMedia 由 Chromium 合成光标且未实现 cursor:'never'（crbug 394133543），
 * 系统层隐藏（cursor.js 三层方案）只管真实屏幕、管不到视频帧里的合成指针。
 * ScreenCaptureKit 的 showsCursor=false 从采集源头不画光标，是画面层的真解。
 * 两层独立、互为保险：系统层保证被控端肉眼无箭头，采集层保证主控端画面无箭头。
 *
 * 仅 macOS 启用；其它平台返回不可用，调用方回退 getDisplayMedia。
 */

const path = require('node:path')
const fs = require('node:fs')
const {spawn} = require('node:child_process')
const logger = require('../core/logger')

const FRAME_SEP = Buffer.from('--mwfhframe\r\nContent-Type: image/jpeg\r\nContent-Length: ')
const HEADER_END = Buffer.from('\r\n\r\n')
const FRAME_END = Buffer.from('\r\n')

let child = null
let starting = null
let lastError = null
let frameSink = null        // 渲染进程帧消费者（由 IPC 注册时注入）
let buf = Buffer.alloc(0)   // stdout 累积缓冲，跨 chunk 拼完整帧

/** 解析 helper 路径：开发期在项目 native 目录，打包后由 extraResources 提供 */
function helperPath() {
    const candidates = [
        path.join(__dirname, '../../native/macos/screen-capture'),
        path.join(process.resourcesPath || '', 'native/macos/screen-capture')
    ]
    for (const p of candidates) {
        try { if (p && fs.existsSync(p)) return p } catch (e) { /* 路径不存在，继续下一个 */ }
    }
    return null
}

/** 从累积缓冲里解析出所有完整 JPEG 帧，剩余不足部分留到下一 chunk */
function extractFrames(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    const frames = []
    while (true) {
        const sep = buf.indexOf(FRAME_SEP)
        if (sep < 0) { buf = Buffer.alloc(0); return frames }
        const headerStart = sep + FRAME_SEP.length
        const headerEnd = buf.indexOf(HEADER_END, headerStart)
        if (headerEnd < 0) return frames   // 头未到齐，等待下一 chunk
        const len = parseInt(buf.slice(headerStart, headerEnd).toString(), 10)
        if (!Number.isFinite(len) || len <= 0) { buf = buf.slice(headerEnd + 4); continue }
        const dataStart = headerEnd + 4
        const dataEnd = dataStart + len
        if (buf.length < dataEnd + FRAME_END.length) return frames  // 帧体未到齐
        frames.push(buf.slice(dataStart, dataEnd))
        buf = buf.slice(dataEnd + FRAME_END.length)
    }
}

/** 注册帧消费者：收到完整 JPEG 帧时调用（参数为 Buffer） */
function setFrameSink(fn) {
    frameSink = typeof fn === 'function' ? fn : null
}

/**
 * 启动采集：成功返回 true。并发调用共享同一次启动。
 * @param {number} fps 采集帧率
 * @returns {Promise<boolean>}
 */
function start(fps = 30) {
    if (child && !child.killed) return Promise.resolve(true)
    if (starting) return starting
    if (process.platform !== 'darwin') return Promise.resolve(false)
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
            if (!ok) logger.error('SCREEN', '原生无光标采集不可用：' + (lastError || '未知原因') +
                '；画面将回退到带光标的系统采集')
            else logger.info('SCREEN', '原生无光标采集已启动（ScreenCaptureKit showsCursor=false）')
            resolve(ok)
        }
        try {
            logger.info('SCREEN', '正在启动原生采集 helper：' + bin)
            child = spawn(bin, [String(fps)], {stdio: ['ignore', 'pipe', 'pipe']})
            child.on('error', (err) => {
                lastError = err.message
                logger.error('SCREEN', '原生采集 helper 启动失败', err)
                finish(false)
            })
            child.stdout.on('data', (chunk) => {
                const frames = extractFrames(chunk)
                for (const frame of frames) {
                    if (frameSink) {
                        try { frameSink(frame) } catch (e) { /* 单帧消费失败不影响后续 */ }
                    }
                }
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
        // 启动超时：8 秒内没有 READY 视为权限或系统不支持
        setTimeout(() => {
            if (!settled) {
                lastError = '原生采集启动超时（检查屏幕录制权限）'
                logger.warn('SCREEN', lastError)
                finish(false)
            }
        }, 8000)
    })
    return starting
}

/** 停止采集：终止 helper 并清空帧缓冲 */
function stop() {
    if (child) {
        try { child.kill('SIGTERM') } catch (e) { /* 已退出 */ }
        child = null
    }
    buf = Buffer.alloc(0)
    lastError = null
}

function available() { return process.platform === 'darwin' && !!helperPath() }
function getError() { return lastError }
function running() { return !!(child && !child.killed) }

module.exports = {start, stop, available, getError, running, setFrameSink}
