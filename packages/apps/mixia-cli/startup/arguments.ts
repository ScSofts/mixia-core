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
const price = nonempty.transform(Number).pipe(z.number().nonnegative())
const environment = z
    .object({
        MIXIA_HOME: nonempty.optional(),
        MIXIA_INPUT_PRICE: price.optional(),
        MIXIA_OUTPUT_PRICE: price.optional(),
        MIXIA_CHAT_KEY: nonempty.optional(),
    })
    .refine((env) => (env.MIXIA_INPUT_PRICE === undefined) === (env.MIXIA_OUTPUT_PRICE === undefined))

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

/** Validate provider credentials and paired pricing inputs before creating a model. */
export function readEnvironment() {
    const env = validate(environment, process.env, 'environment', 'CONFIG')
    const prices =
        env.MIXIA_INPUT_PRICE !== undefined && env.MIXIA_OUTPUT_PRICE !== undefined
            ? { input: env.MIXIA_INPUT_PRICE, output: env.MIXIA_OUTPUT_PRICE }
            : undefined

    return { prices, apiKey: env.MIXIA_CHAT_KEY }
}
