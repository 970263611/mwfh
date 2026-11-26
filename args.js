'use strict'

/**
 * 命令行参数解析
 * 同时兼容 --key=value 与 --key value 两种写法，无值参数记为 true。
 *
 * @param {string[]} argv 参数数组，默认 process.argv
 * @returns {Record<string, string|boolean>}
 */
function parseAppArgs(argv = process.argv) {
    const args = {}

    for (let i = 0; i < argv.length; i++) {
        const item = argv[i]
        if (typeof item !== 'string' || !item.startsWith('--')) continue

        // --key=value 形式
        if (item.includes('=')) {
            const eq = item.indexOf('=')
            const key = item.slice(2, eq)
            if (key) args[key] = item.slice(eq + 1)
            continue
        }

        // --key value 形式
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
