'use strict'

/**
 * 安全桌面输入桥接（主进程侧）。
 *
 * 应用以管理员（非 SYSTEM）运行，注入线程附加在 Default 桌面，登录/锁屏的
 * Winlogon 安全桌面收不到输入。这里借助已具备的管理员权限，从 winlogon.exe
 * 复制 SYSTEM primary token，用 CreateProcessAsUser 在当前会话拉起
 * secure-input-helper.js；helper 以 SYSTEM 身份 OpenInputDesktop + SetThreadDesktop，
 * 注入事件经命名管道从主进程转发过去。
 *
 *  任何失败（非管理员、找不到 winlogon、原生调用报错）一律静默禁用，
 * input.js 回退到原有本进程注入路径，不影响普通桌面远程控制。
 */

const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const net = require('node:net')
const logger = require('../core/logger')

let started = false
let active = false
let server = null
let client = null
let pipeName = ''
let diagPath = ''
let piBuf = null
let api = null
let lastError = ''
let pending = []
let lastConnLogAt = 0

const CREATE_NO_WINDOW = 0x08000000
const CREATE_UNICODE_ENVIRONMENT = 0x00000400
const TOKEN_DUPLICATE = 0x0002
const TOKEN_QUERY = 0x0008
const TOKEN_ASSIGN_PRIMARY = 0x0001
const MAXIMUM_ALLOWED = 0x02000000
const SecurityImpersonation = 2
const TokenPrimary = 1
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const TH32CS_SNAPPROCESS = 0x00000002
const SE_DEBUG_NAME = 'SeDebugPrivilege'
const SE_PRIVILEGE_ENABLED = 0x00000002
const TOKEN_ADJUST_PRIVILEGES = 0x0020

function wide(text) {
    return Buffer.from(text + '\0', 'utf16le')
}

/** 提权当前进程的 SeDebugPrivilege：OpenProcessToken(winlogon) 需要它 */
function enableDebugPrivilege() {
    const hProc = api.GetCurrentProcess()
    const tokBuf = Buffer.alloc(api.ptrSize)
    if (!api.OpenProcessToken(hProc, TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, tokBuf)) return false
    const token = api.readPtr(tokBuf)
    try {
        const luid = Buffer.alloc(8)
        if (!api.LookupPrivilegeValueW(null, wide(SE_DEBUG_NAME), luid)) return false
        // TOKEN_PRIVILEGES { count=1, luid, attributes }
        const tp = Buffer.alloc(24)
        tp.writeUInt32LE(1, 0)
        luid.copy(tp, 8)
        tp.writeUInt32LE(SE_PRIVILEGE_ENABLED, 16)
        return !!api.AdjustTokenPrivileges(token, false, tp, tp.length, null, null)
    } finally {
        api.CloseHandle(token)
    }
}

/** 找到当前会话的 winlogon.exe 进程号：其 token 就是当前会话的 SYSTEM primary token */
function findWinlogonPid() {
    const snap = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if (!snap || snap === api.invalidHandle) return 0
    try {
        // PROCESSENTRY32W：x64 下 568 字节、szExeFile@44；x86 下 296 字节、@36
        const nameOff = api.ptrSize === 8 ? 44 : 36
        const pe = Buffer.alloc(api.ptrSize === 8 ? 568 : 296)
        pe.writeUInt32LE(pe.length, 0)
        if (!api.Process32FirstW(snap, pe)) return 0
        do {
            const pid = pe.readUInt32LE(8)
            const name = pe.toString('utf16le', nameOff, nameOff + 520).split('\0')[0]
            if (name.toLowerCase() !== 'winlogon.exe' || !pid) continue
            const sid = Buffer.alloc(4)
            if (!api.ProcessIdToSessionId(pid, sid)) continue
            if (sid.readUInt32LE(0) === api.WTSGetActiveConsoleSessionId()) return pid
        } while (api.Process32NextW(snap, pe))
        return 0
    } finally {
        api.CloseHandle(snap)
    }
}

/** 从 winlogon.exe 复制 SYSTEM primary token */
function duplicateSystemToken(winlogonPid) {
    const proc = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, winlogonPid)
    if (!proc) return 0
    try {
        const tokBuf = Buffer.alloc(api.ptrSize)
        if (!api.OpenProcessToken(proc, TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY, tokBuf)) return 0
        const src = api.readPtr(tokBuf)
        try {
            const dupBuf = Buffer.alloc(api.ptrSize)
            if (!api.DuplicateTokenEx(src, MAXIMUM_ALLOWED, null, SecurityImpersonation, TokenPrimary, dupBuf)) return 0
            return api.readPtr(dupBuf)
        } finally {
            api.CloseHandle(src)
        }
    } finally {
        api.CloseHandle(proc)
    }
}

/** 构造 CreateProcessAsUserW 需要的 Unicode 环境块 */
function buildEnv() {
    const env = {...process.env, ELECTRON_RUN_AS_NODE: '1'}
    const parts = Object.keys(env)
        .filter(k => env[k] !== undefined && env[k] !== null)
        .map(k => `${k}=${env[k]}`)
    return wide(parts.join('\0') + '\0')
}

/** 以 SYSTEM 权限启动 helper；返回 PROCESS_INFORMATION 缓冲区供退出时收尾 */
function spawnHelper() {
    if (!enableDebugPrivilege()) throw new Error('启用 SeDebugPrivilege 失败')
    const pid = findWinlogonPid()
    if (!pid) throw new Error('未找到当前会话的 winlogon.exe')
    const token = duplicateSystemToken(pid)
    if (!token) throw new Error('复制 SYSTEM token 失败')

    const helperJs = path.join(__dirname, 'secure-input-helper.js')
    const cmd = wide(`"${process.execPath}" "${helperJs}" "${pipeName}" "${diagPath}"`)
    const env = buildEnv()
    // STARTUPINFOW / PROCESS_INFORMATION：x64 为 104/24，x86 为 68/16
    const si = Buffer.alloc(api.ptrSize === 8 ? 104 : 68)
    si.writeUInt32LE(si.length, 0)
    const pi = Buffer.alloc(api.ptrSize === 8 ? 24 : 16)
    try {
        const ok = api.CreateProcessAsUserW(
            token, null, cmd, null, null, false,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            env, null, si, pi)
        if (!ok) throw new Error(`CreateProcessAsUserW 失败 errno=${api.GetLastError()}`)
        return pi
    } finally {
        api.CloseHandle(token)
    }
}

/** 建立命名管道服务端，helper 启动后主动连上来 */
function createServer() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer((sock) => {
            client = sock
            sock.setNoDelay(true)
            const now = Date.now()
            if (now - lastConnLogAt >= 5000) {
                lastConnLogAt = now
                logger.success('INPUT', '安全桌面输入通道已就绪（SYSTEM helper 已连接）')
            }
            for (const line of pending.splice(0)) {
                try { sock.write(line) } catch (e) { /* 断连时丢弃 */ }
            }
            sock.on('error', () => {})
            sock.on('close', () => {
                if (client === sock) client = null
            })
        })
        srv.on('error', (err) => { lastError = err.message; reject(err) })
        srv.listen(pipeName, () => resolve(srv))
    })
}

/**
 * 启动桥接。仅 Windows 生效；任何失败都记录诊断并返回 false，
 * 调用方（input.js）据此继续使用本进程注入。
 */
async function start() {
    if (started || process.platform !== 'win32') return active
    started = true
    try {
        const koffi = require('koffi')
        const kernel32 = koffi.load('kernel32.dll')
        const user32 = koffi.load('user32.dll')
        const advapi32 = koffi.load('advapi32.dll')
        const ptr = process.arch === 'x64' ? 'uint64' : 'uint32'
        api = {
            ptrSize: process.arch === 'x64' ? 8 : 4,
            readPtr: (buf) => process.arch === 'x64' ? buf.readBigUInt64LE(0) : buf.readUInt32LE(0),
            invalidHandle: process.arch === 'x64' ? 0xFFFFFFFFFFFFFFFFn : 0xFFFFFFFF,
            GetCurrentProcess: kernel32.func('uintptr GetCurrentProcess()'),
            OpenProcess: kernel32.func('uintptr OpenProcess(uint32 access, bool inherit, uint32 pid)'),
            CloseHandle: kernel32.func('bool CloseHandle(uintptr handle)'),
            GetLastError: kernel32.func('uint32 GetLastError()'),
            CreateToolhelp32Snapshot: kernel32.func('uintptr CreateToolhelp32Snapshot(uint32 flags, uint32 pid)'),
            Process32FirstW: kernel32.func('bool Process32FirstW(uintptr snap, void* pe)'),
            Process32NextW: kernel32.func('bool Process32NextW(uintptr snap, void* pe)'),
            ProcessIdToSessionId: kernel32.func('bool ProcessIdToSessionId(uint32 pid, void* sid)'),
            WTSGetActiveConsoleSessionId: kernel32.func('uint32 WTSGetActiveConsoleSessionId()'),
            LookupPrivilegeValueW: advapi32.func(`bool LookupPrivilegeValueW(void* system, void* name, void* luid)`),
            OpenProcessToken: advapi32.func('bool OpenProcessToken(uintptr proc, uint32 access, void* token)'),
            AdjustTokenPrivileges: advapi32.func('bool AdjustTokenPrivileges(uintptr token, bool disableAll, void* privileges, uint32 length, void* previous, void* returned)'),
            DuplicateTokenEx: advapi32.func('bool DuplicateTokenEx(uintptr token, uint32 access, void* attrs, int level, int type, void* dup)'),
            CreateProcessAsUserW: advapi32.func('bool CreateProcessAsUserW(uintptr token, void* app, void* cmd, void* pa, void* ta, bool inherit, uint32 flags, void* env, void* cwd, void* si, void* pi)')
        }

        pipeName = `\\\\.\\pipe\\mwfh-secure-input-${process.pid}`
        diagPath = path.join(os.tmpdir(), `mwfh-secure-input-${process.pid}.log`)
        try { fs.writeFileSync(diagPath, '') } catch (e) { diagPath = '' }

        server = await createServer()
        piBuf = spawnHelper()
        active = true
        logger.info('INPUT', '安全桌面输入桥接已启动，等待 SYSTEM helper 连接')
        return true
    } catch (err) {
        lastError = err.message
        logger.warn('INPUT', '安全桌面输入桥接不可用，登录界面输入将受限：' + err.message)
        if (server) {
            try { server.close() } catch (e) { /* 忽略 */ }
            server = null
        }
        active = false
        return false
    }
}

/** 注入一条事件；helper 未连接时暂存在队列，连接后立即冲刷 */
function send(evt) {
    if (!active || !evt) return false
    const line = JSON.stringify(evt) + '\n'
    if (client && !client.destroyed) {
        try { client.write(line); return true } catch (e) { /* 落到 pending */ }
    }
    if (pending.length < 512) pending.push(line)
    return true
}

/** SYSTEM helper 是否已连上；未连上时 input.js 走本进程注入 */
function ready() {
    return active && !!client && !client.destroyed
}

function stop() {
    if (!started) return
    started = false
    active = false
    if (client) {
        try { client.end() } catch (e) { /* 忽略 */ }
        client = null
    }
    if (server) {
        try { server.close() } catch (e) { /* 忽略 */ }
        server = null
    }
    // 释放 PROCESS_INFORMATION 里的进程/线程句柄
    if (piBuf && api) {
        try {
            const off = api.ptrSize === 8 ? 8 : 4
            const h1 = api.ptrSize === 8 ? piBuf.readBigUInt64LE(0) : piBuf.readUInt32LE(0)
            const h2 = api.ptrSize === 8 ? piBuf.readBigUInt64LE(off) : piBuf.readUInt32LE(off)
            api.CloseHandle(h1)
            api.CloseHandle(h2)
        } catch (e) { /* 退出期忽略 */ }
    }
    piBuf = null
    pending = []
}

module.exports = {start, send, ready, stop, lastDiag: () => lastError}
