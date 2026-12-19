import { parseArgs } from 'node:util'
import { z } from 'zod'
import { rpcError } from 'mixia-rpc'

/** Show supported mixia-daemon command-line options on stderr. */
export const usage =
    'Usage: mixia-daemon [--init] [--path $DATA_DIR] [--host 127.0.0.1] [--port 4789] [--allow-remote] [--workspace default] [--core-entry path]'

const nonempty = z.string().trim().min(1)
const workspaceId = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/)
const portSchema = nonempty.transform((value) => Number(value)).pipe(z.int().min(0).max(65535))

const flagsSchema = z.strictObject({
    path: nonempty.optional(),
    init: z.boolean().optional(),
    host: nonempty.optional(),
    port: portSchema.optional(),
    'allow-remote': z.boolean().optional(),
    workspace: workspaceId.optional(),
    'core-entry': nonempty.optional(),
    help: z.boolean().optional(),
})

/** Validated command-line options for the mixia-daemon executable. */
export interface DaemonCliOptions {
    path?: string
    init?: boolean
    host?: string
    port?: number
    allowRemote?: boolean
    workspace?: string
    coreEntry?: string
    help?: boolean
}

/** Parse and validate CLI arguments for mixia-daemon. */
export function parseDaemonOptions(argv: string[] = process.argv.slice(2)): DaemonCliOptions {
    const parsed = parseArgs({
        args: argv,
        allowPositionals: false,
        options: {
            path: { type: 'string', short: 'p' },
            init: { type: 'boolean' },
            host: { type: 'string' },
            port: { type: 'string' },
            'allow-remote': { type: 'boolean' },
            workspace: { type: 'string', short: 'w' },
            'core-entry': { type: 'string' },
            help: { type: 'boolean', short: 'h' },
        },
    })
    const result = flagsSchema.safeParse(parsed.values)
    if (!result.success) {
        throw rpcError('CONFIG', usage)
    }
    return {
        path: result.data.path,
        init: result.data.init,
        host: result.data.host,
        port: result.data.port,
        allowRemote: result.data['allow-remote'],
        workspace: result.data.workspace,
        coreEntry: result.data['core-entry'],
        help: result.data.help,
    }
}
