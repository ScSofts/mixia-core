import { parseArgs } from 'node:util'
import { z } from 'zod'
import { nonempty, workspaceId, validate } from 'mixia-core'

/** Show the supported headless core server flags and optional startup workspace on stderr. */
export const usage = 'Usage: mixia --path $DATA_DIR [workspace]'

const flags = z.strictObject({
    path: nonempty.optional(),
    help: z.boolean().optional(),
})
const cliArgs = z.strictObject({ values: flags, positionals: workspaceId.array().max(1) })

/** Parse command-line flags for the headless JSON-RPC 2.0 core server. */
export function parseOptions() {
    const parsed = parseArgs({
        allowPositionals: true,
        options: {
            path: { type: 'string', short: 'p' },
            help: { type: 'boolean', short: 'h' },
        },
    })
    const { values, positionals } = validate(cliArgs, parsed, usage, 'CONFIG')

    return { ...values, workspace: positionals[0] }
}
