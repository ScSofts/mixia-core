import { z } from 'zod'
import {
    argsSchema,
    eventSchema,
    nonempty,
    isRuntimeError,
    runtimeError,
    validate,
    type RuntimeEvent,
} from 'mixia-core'

/**
 * Defines JSON-RPC 2.0 standard error codes and Mixia server error codes.
 * Codes -32700 through -32603 follow the JSON-RPC 2.0 specification.
 * Codes -32000 through -32010 represent domain-specific runtime failures.
 */
export const RPC_ERRORS = {
    PARSE_ERROR: -32700,
    INVALID_REQUEST: -32600,
    METHOD_NOT_FOUND: -32601,
    INVALID_PARAMS: -32602,
    INTERNAL_ERROR: -32603,
    SERVER_ERROR: -32000,
    NOT_FOUND: -32001,
    DENIED: -32002,
    CONFLICT: -32003,
    BUSY: -32004,
    LOCKED: -32005,
    LIMIT: -32006,
    TIMEOUT: -32007,
    CANCELLED: -32008,
    PATH: -32009,
    DUPLICATE_ID: -32010,
} as const

const runtimeErrorCodes: Record<string, number> = {
    PARSE_ERROR: RPC_ERRORS.PARSE_ERROR,
    INVALID_REQUEST: RPC_ERRORS.INVALID_REQUEST,
    UNKNOWN_METHOD: RPC_ERRORS.METHOD_NOT_FOUND,
    INVALID: RPC_ERRORS.INVALID_PARAMS,
    INTERNAL: RPC_ERRORS.INTERNAL_ERROR,
    NOT_FOUND: RPC_ERRORS.NOT_FOUND,
    DENIED: RPC_ERRORS.DENIED,
    CONFLICT: RPC_ERRORS.CONFLICT,
    BUSY: RPC_ERRORS.BUSY,
    LOCKED: RPC_ERRORS.LOCKED,
    LIMIT: RPC_ERRORS.LIMIT,
    TIMEOUT: RPC_ERRORS.TIMEOUT,
    CANCELLED: RPC_ERRORS.CANCELLED,
    PATH: RPC_ERRORS.PATH,
    DUPLICATE_ID: RPC_ERRORS.DUPLICATE_ID,
}

const rpcIdSchema = z.union([z.string(), z.int(), z.null()])
const paramsSchema = z.union([argsSchema, z.array(z.unknown())])
const requestSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    id: rpcIdSchema.optional(),
    method: nonempty,
    params: paramsSchema.optional(),
})
const errorSchema = z.strictObject({
    code: z.int(),
    message: z.string(),
    data: z.strictObject({ code: nonempty }).optional(),
})
const definedValue = z.unknown().refine((value) => value !== undefined, 'Result required')
const resultResponseSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    result: definedValue,
    id: rpcIdSchema,
})
const errorResponseSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    error: errorSchema,
    id: rpcIdSchema,
})
const responseSchema = z.union([resultResponseSchema, errorResponseSchema])
const notificationSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    method: z.literal('runtime.event'),
    params: eventSchema,
})
const outboundSchema = z.union([responseSchema, notificationSchema, z.array(responseSchema).min(1)])

/** Identifies a JSON-RPC 2.0 request or response envelope (string, safe integer or null). */
export type RpcId = z.infer<typeof rpcIdSchema>

/** Identifies an active non-null request ID tracked for duplicate-ID protection. */
export type PendingId = Exclude<RpcId, null>

/**
 * Describes a JSON-RPC 2.0 error object with Mixia's symbolic failure code in data.
 * Standard integer codes enable generic JSON-RPC handling while data.code preserves
 * stable domain branching without exposing internal diagnostics.
 */
export interface RpcError {
    code: number
    message: string
    data?: { code: string }
}

/**
 * Describes an outgoing JSON-RPC 2.0 success or error response.
 * Exactly one of result or error is present. Unidentifiable requests carry id: null.
 */
export type RpcResponse =
    { jsonrpc: '2.0'; result: unknown; id: RpcId } | { jsonrpc: '2.0'; error: RpcError; id: RpcId }

/**
 * Describes an unsolicited server-to-client JSON-RPC 2.0 notification.
 * Notifications omit id and carry validated operational runtime metadata in params.
 */
export interface RpcNotification {
    jsonrpc: '2.0'
    method: 'runtime.event'
    params: RuntimeEvent
}

/** Describes any validated JSON-RPC 2.0 payload written as one stdout line. */
export type Outbound = RpcResponse | RpcNotification | RpcResponse[]

/**
 * Describes a validated incoming JSON-RPC 2.0 request or notification.
 * When notification is true, no id was provided and the server must not reply.
 */
export type ParsedRequest =
    | { notification: true; method: string; params: Record<string, unknown> | unknown[] }
    | { notification: false; id: RpcId; method: string; params: Record<string, unknown> | unknown[] }

/** Check whether an unknown value is a non-null, non-array object. */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Convert failures to JSON-RPC 2.0 error objects without exposing internal diagnostics. */
export function failure(error: unknown): RpcError {
    if (isRuntimeError(error)) {
        const code = runtimeErrorCodes[error.code] ?? RPC_ERRORS.SERVER_ERROR
        return { code, message: error.message, data: { code: error.code } }
    }
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { code: RPC_ERRORS.NOT_FOUND, message: 'Resource not found', data: { code: 'NOT_FOUND' } }
    }
    return { code: RPC_ERRORS.INTERNAL_ERROR, message: 'Request failed', data: { code: 'INTERNAL' } }
}

/** Construct a JSON-RPC 2.0 success response and normalize undefined results to null. */
export function resultResponse(id: RpcId, result: unknown): RpcResponse {
    return { jsonrpc: '2.0', result: result ?? null, id }
}

/** Construct a JSON-RPC 2.0 error response for the given identifier and failure. */
export function errorResponse(id: RpcId, error: unknown): RpcResponse {
    return { jsonrpc: '2.0', error: failure(error), id }
}

/** Construct a JSON-RPC 2.0 notification carrying one operational runtime event. */
export function eventNotification(event: RuntimeEvent): RpcNotification {
    return { jsonrpc: '2.0', method: 'runtime.event', params: event }
}

/** Validate an outgoing JSON-RPC 2.0 message or batch and serialize one JSON line. */
export function encode(message: Outbound) {
    return JSON.stringify(validate(outboundSchema, message, 'message', 'INTERNAL')) + '\n'
}

/** Decode one input line or raise a JSON-RPC 2.0 parse error. */
export function decode(line: string) {
    try {
        return JSON.parse(line) as unknown
    } catch {
        throw runtimeError('PARSE_ERROR', 'Parse error')
    }
}

/** Extract a valid response ID from a raw input object, falling back to null when unusable. */
export function inspectId(input: unknown): RpcId {
    if (!isRecord(input) || !Object.hasOwn(input, 'id')) {
        return null
    }
    const parsed = rpcIdSchema.safeParse(input.id)
    return parsed.success ? parsed.data : null
}

/** Validate a JSON-RPC 2.0 request or notification envelope. */
export function parseRequest(input: unknown): ParsedRequest {
    if (!isRecord(input)) {
        throw runtimeError('INVALID_REQUEST', 'Invalid Request')
    }
    const hasId = Object.hasOwn(input, 'id')
    const parsed = requestSchema.safeParse(input)
    if (!parsed.success) {
        throw runtimeError('INVALID_REQUEST', 'Invalid Request')
    }
    const params = parsed.data.params ?? {}
    if (!hasId) {
        return { notification: true, method: parsed.data.method, params }
    }
    return { notification: false, id: parsed.data.id ?? null, method: parsed.data.method, params }
}
