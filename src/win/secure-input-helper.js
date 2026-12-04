'use strict'

/**
 * Windows 安全桌面输入注入 helper（由 secure-input-bridge 以 SYSTEM 权限启动）。
 *
 * 为什么需要它：登录/锁屏界面属于 Winlogon 安全桌面，普通进程（哪怕管理员）
 * 的线程附加在 Default 桌面，keybd_event/SendInput 全部投到 Default，密码框
 * 一个字符都收不到。SYSTEM 进程可以 OpenInputDesktop 拿到当前正在接收输入的
 * 桌面（含 Winlogon），SetThreadDesktop 后注入才真正落到密码框。
 *
 * 本进程不解释按键语义：主控端 input.js 已完成 code→VK/扫描码/标志位换算，
 * 这里只负责「切桌面 + 调 Win32 注入」。收到命名管道的一行 JSON 执行一条事件，
 * 管道断开即退出。所有诊断写入传入的日志文件（无窗口，stdout 不可见）。
 */

const fs = require('fs')
const net = require('net')
const koffi = require('koffi')

const user32 = koffi.load('user32.dll')
const kernel32 = koffi.load('kernel32.dll')

const OpenInputDesktop = user32.func('void* OpenInputDesktop(uint32 dwFlags, bool fInherit, uint32 dwDesiredAccess)')
const SetThreadDesktop = user32.func('bool SetThreadDesktop(void* hDesktop)')
const CloseDesktop = user32.func('bool CloseDesktop(void* hDesktop)')
const GetUserObjectInformationW = user32.func('bool GetUserObjectInformationW(void* hObj, int32 nIndex, void* pvInfo, uint32 nLength, void* lpnLengthNeeded)')
const SendInput = user32.func('uint32 SendInput(uint32 nInputs, void* pInputs, int32 cbSize)')
const keybdEvent = user32.func('void keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)')
const SetCursorPos = user32.func('bool SetCursorPos(int32 x, int32 y)')
const GetLastError = kernel32.func('uint32 GetLastError()')

const GENERIC_ALL = 0x10000000
const UOI_NAME = 2
const x64 = process.arch === 'x64'
const INPUT_SIZE = x64 ? 40 : 28
const UNION_OFF = x64 ? 8 : 4

const logPath = process.argv[3] || ''
const pipeName = process.argv[2]

let hDesk = null
let lastDeskName = ''
let diagCount = 0

function diag(text) {
    if (!logPath || diagCount++ > 200) return
    try {
        fs.appendFileSync(logPath,
            `[${new Date().toISOString()}] pid=${process.pid} ${text}\n`)
    } catch (e) { /* 日志失败不影响注入 */ }
}

function desktopName(h) {
    try {
        const buf = Buffer.alloc(128)
        const needed = Buffer.alloc(4)
        if (!GetUserObjectInformationW(h, UOI_NAME, buf, buf.length, needed)) return '?'
        // 用 API 回写的字节数解码：按 [0,0] 找终止符会把 UTF-16 字符间的高位
        // 零字节误判成结尾，桌面名会被截成 "Winlogo"。
        let bytes = Math.min(needed.readUInt32LE(0), buf.length)
        bytes -= bytes % 2
        return buf.toString('utf16le', 0, bytes).replace(/\0+$/, '')
    } catch (e) { return '?' }
}

/**
 * 把线程切到当前接收输入的桌面。登录/锁屏切换时 desktop 名会变化，
 * 每条事件都重新查询一次，保证注入始终落到用户正在看的那张桌面。
 */
function attachInputDesktop() {
    const h = OpenInputDesktop(0, false, GENERIC_ALL)
    if (!h) {
        diag(`OpenInputDesktop 失败 errno=${GetLastError()}`)
        return false
    }
    const name = desktopName(h)
    if (name !== lastDeskName) {
        diag(`输入桌面切换为 ${name}（原 ${lastDeskName || '无'}）`)
        lastDeskName = name
    }
    if (!SetThreadDesktop(h)) {
        diag(`SetThreadDesktop 失败 errno=${GetLastError()} desktop=${name}`)
        CloseDesktop(h)
        return false
    }
    if (hDesk && hDesk !== h) {
        try { CloseDesktop(hDesk) } catch (e) { /* 旧句柄释放失败忽略 */ }
    }
    hDesk = h
    return true
}

function sendBatch(items) {
    if (!Array.isArray(items) || !items.length) return false
    const buf = Buffer.alloc(INPUT_SIZE * items.length)
    items.forEach((it, i) => {
        const off = i * INPUT_SIZE
        // INPUT.type=0（MOUSE），其余字段全部按各自 off 写入
        buf.writeUInt32LE(0, off)
        buf.writeInt32LE(it.dx | 0, off + UNION_OFF)
        buf.writeInt32LE(it.dy | 0, off + UNION_OFF + 4)
        buf.writeUInt32LE((it.data || 0) >>> 0, off + UNION_OFF + 8)
        buf.writeUInt32LE(it.flags >>> 0, off + UNION_OFF + 12)
        buf.writeUInt32LE((it.time || 0) >>> 0, off + UNION_OFF + 16)
        if (x64) buf.writeBigUInt64LE(0n, off + UNION_OFF + 24)
        else buf.writeUInt32LE(0, off + UNION_OFF + 20)
    })
    try {
        return SendInput(items.length, buf, INPUT_SIZE) === items.length
    } catch (e) {
        diag('SendInput 异常：' + e.message)
        return false
    }
}

function inject(evt) {
    if (!evt || !evt.t) return
    if (!attachInputDesktop()) return
    switch (evt.t) {
        case 'key':
            keybdEvent(evt.vk >>> 0, evt.scan >>> 0, evt.flags >>> 0, 0)
            break
        case 'move':
            SetCursorPos(evt.x | 0, evt.y | 0)
            break
        case 'mouse':
            sendBatch([{dx: 0, dy: 0, data: evt.data || 0, flags: evt.flags, time: evt.time || 0}])
            break
        case 'batch':
            sendBatch(evt.items)
            break
        default:
            break
    }
}

diag('helper 启动，pipe=' + pipeName)

if (!pipeName) {
    diag('缺少管道名参数，退出')
    process.exit(1)
}

let pending = ''
const sock = net.connect(pipeName)
sock.setNoDelay(true)
sock.on('connect', () => {
    diag('已连接控制管道')
    attachInputDesktop()
})
sock.on('data', (chunk) => {
    pending += chunk.toString('utf8')
    let nl
    while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl)
        pending = pending.slice(nl + 1)
        if (!line) continue
        try { inject(JSON.parse(line)) } catch (e) { diag('事件解析失败：' + e.message) }
    }
})
sock.on('error', (err) => {
    diag('管道错误：' + err.message)
    process.exit(1)
})
sock.on('close', () => {
    diag('管道关闭，helper 退出')
    process.exit(0)
})

// 看门狗：30 秒内没连上控制管道就自杀，避免残留 SYSTEM 进程
setTimeout(() => {
    if (!sock.writable) {
        diag('连接超时，helper 退出')
        process.exit(1)
    }
}, 30000).unref()
