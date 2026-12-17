import { z } from 'zod'
import {
    argsSchema,
    check,
    eventSchema,
    nonempty,
    isRuntimeError,
    runtimeError,
    validate,
    type RuntimeEvent,
} from 'mixia-core'
const requestId = z.union([nonempty, z.int()])
const idOnly = z.object({ id: requestId })
const requestSchema = z.strictObject({
    v: z.literal(1).optional(),
    id: requestId,
    method: nonempty,
    params: argsSchema.default({}),
})
const messageSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('result'), id: requestId, result: z.unknown() }),
    z.strictObject({
        type: z.literal('error'),
        id: requestId.nullable(),
        error: z.strictObject({ code: nonempty, message: z.string() }),
    }),
    z.strictObject({ type: z.literal('event'), event: eventSchema }),
])

/** Identifies one client request while its asynchronous reply is pending. */
export type Id = z.infer<typeof requestId>

/**
 * Describes an outgoing result, error or operational event.
 * Replies repeat the client ID. An unidentifiable request has a null error ID.
 */
export type Message =
    | { type: 'result'; id: Id; result: unknown }
    | { type: 'error'; id: Id | null; error: { code: string; message: string } }
    | { type: 'event'; event: RuntimeEvent }

/** Convert failures to client-safe codes and messages without exposing internal diagnostics. */
export function failure(error: unknown) {
    if (isRuntimeError(error)) {
        return { code: error.code, message: error.message }
    }
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { code: 'NOT_FOUND', message: 'Resource not found' }
    }
    return { code: 'INTERNAL', message: 'Request failed' }
}

/** Validate a server message and serialize one versioned JSON line. */
export function encode(message: Message) {
    return JSON.stringify({ v: 1, ...validate(messageSchema, message, 'message', 'INTERNAL') }) + '\n'
}

/** Decode one input line or raise the protocol's parse error. */
export function decode(line: string) {
    try {
        return JSON.parse(line) as unknown
    } catch {
        throw runtimeError('PARSE_ERROR', 'Expected one JSON object per line')
    }
}

/** Extract a usable request ID and reject collisions with pending operations. */
export function identify(input: unknown, pending: ReadonlyMap<Id, unknown>) {
    const key = validate(idOnly, input, 'request ID').id
    check(!pending.has(key), 'Request ID already in use', 'DUPLICATE_ID')
    return key
}

/** Check the request envelope and distinguish unsupported protocol versions. */
export function request(input: unknown) {
    const parsed = requestSchema.safeParse(input)
    if (parsed.success) {
        return parsed.data
    }
    if (parsed.error.issues.some((issue) => issue.path[0] === 'v')) {
        throw runtimeError('VERSION', 'Unsupported API version')
    }
    throw runtimeError('INVALID', 'Invalid request envelope')
}
