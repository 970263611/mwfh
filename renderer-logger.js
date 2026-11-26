/**
 * 渲染进程统一日志模块
 *
 * 必须在 webrtc.js / monitor.js 之前引入。
 * 同时暴露 AppLog（分级 API）与 pushLog（兼容旧调用），共用唯一输出链路：
 *   IPC 持久化 + 页面追踪面板；不写浏览器控制台，也不写主进程终端
 */

;(function (global) {
    'use strict'
    const LEVEL_TYPE = {
        info: 'log-info',
        success: 'log-succ',
        warn: 'log-warn',
        error: 'log-err'
    }
    const SCOPE_CN = {
        RTC: '远程连接', INPUT: '键鼠监听', UI: '界面', LOG: '日志'
    }

    function timestamp() {
        const d = new Date()
        const p = (n) => String(n).padStart(2, '0')
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }

    /**
     * 写一条日志
     * @param {string} target 模块或来源
     * @param {string} msg 正文
     * @param {'log-info'|'log-succ'|'log-warn'|'log-err'} type 类型
     */
    function push(target, msg, type = 'log-info') {
        const scope = SCOPE_CN[target] || String(target)
        const trace = {time: timestamp(), target: scope, msg: String(msg), type}

        if (global.ea && typeof global.ea.addTrace === 'function') {
            global.ea.addTrace(trace)
        }
        if (typeof global.renderLog === 'function') global.renderLog()
        return trace
    }

    global.AppLog = {
        push,
        info: (target, msg) => push(target, msg, LEVEL_TYPE.info),
        success: (target, msg) => push(target, msg, LEVEL_TYPE.success),
        warn: (target, msg) => push(target, msg, LEVEL_TYPE.warn),
        error: (target, msg) => push(target, msg, LEVEL_TYPE.error)
    }

    // 兼容既有调用点；后续新代码统一使用 AppLog.*
    global.pushLog = push
})(window)
