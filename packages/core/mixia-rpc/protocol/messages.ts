import { z } from 'zod'
import { mapRpcError, rpcError, type ErrorMapper, type RpcError } from './errors.js'

const nonempty = z.string().min(1)
const recordSchema = z.record(z.string(), z.unknown())

/** Validates a JSON-RPC 2.0 request or response identifier (string, safe integer or null). */
export const rpcIdSchema = z.union([z.string(), z.int(), z.null()])

/** Validates named object parameters or positional parameter arrays. */
export const rpcParamsSchema = z.union([recordSchema, z.array(z.unknown())])

/** Validates a JSON-RPC 2.0 error object carrying an optional symbolic data.code. */
export const rpcErrorSchema = z.strictObject({
    code: z.int(),
    message: z.string(),
    data: z.strictObject({ code: nonempty }).optional(),
})

const definedValue = z.unknown().refine((value) => value !== undefined, 'Result required')

/** Validates a JSON-RPC 2.0 request or notification envelope. */
export const rpcRequestSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    id: rpcIdSchema.optional(),
    method: nonempty,
    params: rpcParamsSchema.optional(),
})

/** Validates a JSON-RPC 2.0 success response envelope. */
export const rpcResultResponseSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    result: definedValue,
    id: rpcIdSchema,
})

/** Validates a JSON-RPC 2.0 error response envelope. */
export const rpcErrorResponseSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    error: rpcErrorSchema,
    id: rpcIdSchema,
})

/** Validates either a success or error JSON-RPC 2.0 response envelope. */
export const rpcResponseSchema = z.union([rpcResultResponseSchema, rpcErrorResponseSchema])

/** Validates an outgoing JSON-RPC 2.0 notification envelope. */
export const rpcNotificationSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    method: nonempty,
    params: recordSchema.optional(),
})

/** Validates any single or batch JSON-RPC 2.0 wire payload. */
export const rpcWireSchema = z.union([
    rpcRequestSchema,
    rpcResponseSchema,
    rpcNotificationSchema,
    z.array(z.union([rpcRequestSchema, rpcResponseSchema, rpcNotificationSchema])).min(1),
])

/** Identifies a JSON-RPC 2.0 request or response envelope (string, safe integer or null). */
export type RpcId = z.infer<typeof rpcIdSchema>

/** Identifies an active non-null request ID tracked for duplicate-ID protection. */
export type PendingId = Exclude<RpcId, null>

/** Describes an outgoing JSON-RPC 2.0 request expecting a response. */
export interface RpcRequest {
    jsonrpc: '2.0'
    id: RpcId
    method: string
    params?: Record<string, unknown>
}

/** Describes a JSON-RPC 2.0 notification without an id member. */
export interface RpcNotification<P = Record<string, unknown>> {
    jsonrpc: '2.0'
    method: string
    params?: P
}

/**
 * Describes a JSON-RPC 2.0 success or error response.
 * Exactly one of result or error is present. Unidentifiable requests carry id: null.
 */
export type RpcResponse =
    { jsonrpc: '2.0'; result: unknown; id: RpcId } | { jsonrpc: '2.0'; error: RpcError; id: RpcId }

/** Describes any validated JSON-RPC 2.0 payload serialized as one line. */
export type RpcWireMessage = RpcRequest | RpcNotification | RpcResponse | RpcResponse[]

/**
 * Describes a validated incoming JSON-RPC 2.0 request or notification.
 * When notification is true, no id was provided and the receiver must not reply.
 */
export type ParsedRequest =
    | { notification: true; method: string; params: Record<string, unknown> | unknown[] }
    | { notification: false; id: RpcId; method: string; params: Record<string, unknown> | unknown[] }

/** Check whether an unknown value is a non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Determine whether a decoded JSON value has the shape of a JSON-RPC 2.0 response. */
export function isResponseCandidate(value: unknown): boolean {
    if (!isRecord(value) || Object.hasOwn(value, 'method')) {
        return false
    }
    return Object.hasOwn(value, 'result') || Object.hasOwn(value, 'error')
}

/** Enforce named object parameters while rejecting positional arrays with -32602. */
export function namedParams(params: Record<string, unknown> | unknown[]): Record<string, unknown> {
    if (Array.isArray(params)) {
        throw rpcError('INVALID', 'Named parameters object required')
    }
    return params
}

/** Construct a JSON-RPC 2.0 request object with optional named parameters. */
export function requestMessage(id: RpcId, method: string, params?: Record<string, unknown>): RpcRequest {
    return params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }
}

/** Construct a JSON-RPC 2.0 notification object with optional named parameters. */
export function notificationMessage<P extends Record<string, unknown>>(
    method: string,
    params?: P,
): RpcNotification<P> {
    return params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }
}

/** Construct a JSON-RPC 2.0 success response and normalize undefined results to null. */
export function resultResponse(id: RpcId, result: unknown): RpcResponse {
    return { jsonrpc: '2.0', result: result ?? null, id }
}

/** Construct a JSON-RPC 2.0 error response using the supplied or default error mapper. */
export function errorResponse(id: RpcId, error: unknown, mapError: ErrorMapper = mapRpcError): RpcResponse {
    return { jsonrpc: '2.0', error: mapError(error), id }
}

/** Validate a JSON-RPC 2.0 wire payload and serialize it as a single newline-terminated line. */
export function encode(message: RpcWireMessage): string {
    const parsed = rpcWireSchema.safeParse(message)
    if (!parsed.success) {
        throw rpcError('INTERNAL', 'Invalid outgoing JSON-RPC message')
    }
    return JSON.stringify(parsed.data) + '\n'
}

/** Decode one UTF-8 JSON line or throw a JSON-RPC 2.0 parse error (-32700). */
export function decode(line: string): unknown {
    try {
        return JSON.parse(line) as unknown
    } catch {
        throw rpcError('PARSE_ERROR', 'Parse error')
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

/** Validate an incoming JSON-RPC 2.0 request or notification envelope. */
export function parseRequest(input: unknown): ParsedRequest {
    if (!isRecord(input)) {
        throw rpcError('INVALID_REQUEST', 'Invalid Request')
    }
    const hasId = Object.hasOwn(input, 'id')
    const parsed = rpcRequestSchema.safeParse(input)
    if (!parsed.success) {
        throw rpcError('INVALID_REQUEST', 'Invalid Request')
    }
    const params = parsed.data.params ?? {}
    if (!hasId) {
        return { notification: true, method: parsed.data.method, params }
    }
    return { notification: false, id: parsed.data.id ?? null, method: parsed.data.method, params }
}

/** Validate an incoming JSON-RPC 2.0 response envelope for an outbound call. */
export function parseResponse(input: unknown): RpcResponse {
    const parsed = rpcResponseSchema.safeParse(input)
    if (!parsed.success) {
        throw rpcError('INVALID_REQUEST', 'Invalid Response')
    }
    return parsed.data
}
