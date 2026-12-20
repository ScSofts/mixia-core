import { parseArgs } from 'node:util'
import { z } from 'zod'
import { LOG_CATEGORIES, LOG_LEVELS, type LogCategory, type LogLevel } from 'mixia-core'
import { checkRpc } from 'mixia-rpc'

/** Authoritative list of supported mixia-daemon CLI subcommands. */
export const DAEMON_COMMANDS = ['init', 'run', 'status', 'restart', 'stop', 'logs'] as const

/** Union of supported mixia-daemon CLI subcommands. */
export type DaemonCommand = (typeof DAEMON_COMMANDS)[number]

const commands = z.enum(DAEMON_COMMANDS)
const categorySchema = z.enum(LOG_CATEGORIES)
const levelSchema = z.enum(LOG_LEVELS)
const limitSchema = z.coerce.number().int().positive().max(500)

/** Describe CLI operations and direct listener configuration to the home file. */
export const usage = [
    `Usage: mixia-daemon <${DAEMON_COMMANDS.join('|')}> [--path <directory>]`,
    '       mixia-daemon run [--path <directory>] [--detach]',
    '       mixia-daemon logs [--path <directory>] [--category daemon|kernels|workers] [--level debug|info|warn|error] [--limit <1-500>]',
    'Configure network, supervisor and logging settings in daemon/daemon.toml.',
].join('\n')

/** Validated log filter flags accepted exclusively by the logs subcommand. */
export interface LogCommandFilters {
    category?: LogCategory
    level?: LogLevel
    limit?: number
}

/** Validate optional logs subcommand filters and reject them on other subcommands. */
function parseLogFilters(
    command: DaemonCommand,
    values: { category?: string; level?: string; limit?: string },
): LogCommandFilters {
    const hasLogFlag =
        values.category !== undefined || values.level !== undefined || values.limit !== undefined
    checkRpc(!hasLogFlag || command === 'logs', 'Log filter flags are only valid with logs', 'INVALID')
    if (!hasLogFlag) {
        return {}
    }
    const category = values.category === undefined ? undefined : categorySchema.safeParse(values.category)
    checkRpc(
        !category || category.success,
        'Invalid --category (expected daemon, kernels or workers)',
        'INVALID',
    )
    const level = values.level === undefined ? undefined : levelSchema.safeParse(values.level)
    checkRpc(!level || level.success, 'Invalid --level (expected debug, info, warn or error)', 'INVALID')
    const limit = values.limit === undefined ? undefined : limitSchema.safeParse(values.limit)
    checkRpc(!limit || limit.success, 'Invalid --limit (expected integer 1..500)', 'INVALID')
    return {
        ...(category?.success ? { category: category.data } : {}),
        ...(level?.success ? { level: level.data } : {}),
        ...(limit?.success ? { limit: limit.data } : {}),
    }
}

/** Validate one management command. Only run accepts --detach and only logs accepts filter flags. */
export function parseDaemonOptions(argv: string[] = process.argv.slice(2)) {
    const { values, positionals } = parseArgs({
        args: argv,
        options: {
            path: { type: 'string', short: 'p' },
            detach: { type: 'boolean' },
            category: { type: 'string', short: 'c' },
            level: { type: 'string', short: 'l' },
            limit: { type: 'string', short: 'n' },
            help: { type: 'boolean', short: 'h' },
        },
        allowPositionals: true,
        strict: true,
    })
    if (values.help) {
        return { command: 'help' as const }
    }
    const command = commands.safeParse(positionals[0])
    checkRpc(command.success && positionals.length === 1, usage, 'INVALID')
    checkRpc(!values.detach || command.data === 'run', '--detach is only valid with run', 'INVALID')
    checkRpc(values.path === undefined || values.path.trim(), 'Expected a nonempty --path', 'INVALID')
    const filters = parseLogFilters(command.data, values)
    return { command: command.data, path: values.path, detach: values.detach ?? false, ...filters }
}
