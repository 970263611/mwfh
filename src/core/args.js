'use strict'

/**
 * 将命令行参数解析为键值对象，供启动流程与各业务模块读取。
 * 支持 --key=value 与 --key value 两种写法；无后继值的参数记为 true。
 * 由 main.js 启动时调用，结果写入 ctx.args，db / http 等模块据此取得 dbDir、port 等配置。
 *
 * @param {string[]} argv 参数数组，默认 process.argv
 * @returns {Record<string, string|boolean>} 参数名到字符串值或布尔值的映射
 */
function parseAppArgs(argv = process.argv) {
    const args = {}

    for (let i = 0; i < argv.length; i++) {
        const item = argv[i]
        if (typeof item !== 'string' || !item.startsWith('--')) continue

        // 等号写法：键与值在同一参数内，以首个等号分隔
        if (item.includes('=')) {
            const eq = item.indexOf('=')
            const key = item.slice(2, eq)
            if (key) args[key] = item.slice(eq + 1)
            continue
        }

        // 空格写法：值取下一个非选项参数，缺失时记为 true
        const key = item.slice(2)
        if (!key) continue
        const next = argv[i + 1]
        if (next !== undefined && !String(next).startsWith('--')) {
            args[key] = next
            i++
        } else {
            args[key] = true
        }
    }

    return args
}

module.exports = {parseAppArgs}
