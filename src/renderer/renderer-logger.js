/**
 * 渲染进程统一日志模块
 *
 * 必须先于 webrtc.js / monitor.js 引入，供其他渲染脚本调用。
 * 暴露 AppLog（分级 API）与 pushLog（函数别名），共用输出链路：经 ea.addTrace 交给主进程持久化，并调用 renderLog 刷新追踪面板
 *   不写入浏览器控制台，也不写入主进程终端
 */

;(function (global) {
    'use strict'
    const LEVEL_TYPE = {
        info: 'log-info',
        success: 'log-succ',
        warn: 'log-warn',
        error: 'log-err'
    }
    // 与主进程共用五类来源名，避免同一事件在主进程与页面显示成不同分类
    const SCOPE_CN = {
        RTC: '远程连接',
        INPUT: '键鼠控制',
        TRANSFER: '文件传输',
        NODE: '节点配置', CONFIG: '节点配置',
        UI: '系统', LOG: '系统', 系统: '系统'
    }

    function timestamp() {
        const d = new Date()
        const p = (n) => String(n).padStart(2, '0')
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }

    /**
     * 构造一条日志并分发到主进程持久化与页面追踪面板，返回构造出的 trace 对象
     * @param {string} target 模块或来源，经 SCOPE_CN 映射为中文显示名
     * @param {string} msg 正文，统一转为字符串
     * @param {'log-info'|'log-succ'|'log-warn'|'log-err'} type 类型，来自 LEVEL_TYPE
     */
    function push(target, msg, type = 'log-info') {
        const scope = SCOPE_CN[target] || String(target)
        const trace = {time: timestamp(), target: scope, msg: String(msg), type}

        if (global.ea && typeof global.ea.addTrace === 'function') {
            global.ea.addTrace(trace)
        }
        // 界面刷新由主进程 trace-show 推送统一驱动（写库成功后推一次），
        // 渲染层不再自己调 renderLog——否则一条日志触发两次全量重绘，
        // 并发时多次 getTraces 交错导致列表重复/抖动
        return trace
    }

    global.AppLog = {
        push,
        info: (target, msg) => push(target, msg, LEVEL_TYPE.info),
        success: (target, msg) => push(target, msg, LEVEL_TYPE.success),
        warn: (target, msg) => push(target, msg, LEVEL_TYPE.warn),
        error: (target, msg) => push(target, msg, LEVEL_TYPE.error)
    }

    // pushLog 是 push 的别名，供已有调用点继续使用，与 AppLog.* 指向同一函数
    global.pushLog = push
})(window)
