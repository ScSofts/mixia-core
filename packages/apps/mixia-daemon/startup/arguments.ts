import { parseArgs } from 'node:util'
import { z } from 'zod'
import { checkRpc } from 'mixia-rpc'

/** Authoritative list of supported mixia-daemon CLI subcommands. */
export const DAEMON_COMMANDS = ['init', 'run', 'status', 'restart', 'stop'] as const

/** Union of supported mixia-daemon CLI subcommands. */
export type DaemonCommand = (typeof DAEMON_COMMANDS)[number]

const commands = z.enum(DAEMON_COMMANDS)

/** Describe CLI operations and direct listener configuration to the home file. */
export const usage = [
    `Usage: mixia-daemon <${DAEMON_COMMANDS.join('|')}> [--path <directory>]`,
    '       mixia-daemon run [--path <directory>] [--detach]',
    'Configure network and supervisor settings in daemon/daemon.toml.',
].join('\n')

/** Validate one management command. Only run may launch in the background explicitly. */
export function parseDaemonOptions(argv: string[] = process.argv.slice(2)) {
    const { values, positionals } = parseArgs({
        args: argv,
        options: {
            path: { type: 'string', short: 'p' },
            detach: { type: 'boolean' },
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
    return { command: command.data, path: values.path, detach: values.detach ?? false }
}
