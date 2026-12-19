import { z } from 'zod'
import { check } from '../common.js'
import { inferenceSchema, responseSchema } from '../schema/model.js'

const identity = z.strictObject({
    tid: z.uuid(),
    kernel_tid: z.uuid(),
    slot: z.int().nonnegative().optional(),
    assignment: z.uuid(),
})
const correlation = z.strictObject({ assignment: z.uuid(), turn: z.uuid() })

/** Admit exactly one task identity and one private model input per command. */
export const request = correlation.extend({
    init: z.strictObject({ identity, settings: z.unknown() }).optional(),
    input: inferenceSchema.omit({ signal: true }),
})

/** Keep private provider diagnostics inside the child, returning only coded failures. */
export const reply = correlation.extend({
    outcome: z.union([
        z.strictObject({ response: responseSchema }),
        z.strictObject({ error: z.enum(['PROVIDER', 'AGENT_FAILED', 'LIMIT']) }),
    ]),
})

const maximum = 16 * 1024 * 1024

/** Serialize private IPC separately from JSON-RPC and limit each message to 16 MiB. */
export function encode(value: unknown) {
    const message = JSON.stringify(value)
    check(Buffer.byteLength(message) <= maximum, 'Agent message too large', 'LIMIT')
    return message
}

/** Reject invalid frames before interpreting their assignment and turn fields. */
export function decode(value: unknown): unknown {
    check(
        typeof value === 'string' && Buffer.byteLength(value) <= maximum,
        'Invalid agent message',
        'AGENT_PROTOCOL',
    )
    return JSON.parse(value)
}
