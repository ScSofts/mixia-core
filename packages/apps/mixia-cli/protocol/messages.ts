import { z } from 'zod'
import { eventSchema, isRuntimeError, validate, type RuntimeEvent } from 'mixia-core'
import {
    decode,
    encode as encodeRpc,
    errorResponse as rpcErrorResponse,
    inspectId,
    mapRpcError,
    parseRequest,
    resolveRpcCode,
    resultResponse,
    RPC_ERRORS,
    type PendingId,
    type RpcError,
    type RpcId,
    type RpcNotification,
    type RpcResponse,
    type RpcWireMessage,
} from 'mixia-rpc'

const notificationSchema = z.strictObject({
    jsonrpc: z.literal('2.0'),
    method: z.literal('runtime.event'),
    params: eventSchema,
})

/** Re-export shared JSON-RPC 2.0 wire helpers and error constants from mixia-rpc. */
export { decode, inspectId, parseRequest, resultResponse, RPC_ERRORS }

/** Re-export shared JSON-RPC 2.0 identifier, error and response types from mixia-rpc. */
export type { PendingId, RpcError, RpcId, RpcResponse }

/**
 * Describes an unsolicited server-to-client JSON-RPC 2.0 notification.
 * Notifications omit id and carry validated operational runtime metadata in params.
 */
export interface RuntimeEventNotification extends RpcNotification<RuntimeEvent> {
    method: 'runtime.event'
    params: RuntimeEvent
}

/** Describes any validated JSON-RPC 2.0 payload written as one stdout line. */
export type Outbound = RpcWireMessage | RuntimeEventNotification

/** Convert runtime and RPC failures to JSON-RPC 2.0 error objects without leaking internals. */
export function failure(error: unknown): RpcError {
    if (isRuntimeError(error)) {
        return {
            code: resolveRpcCode(error.code),
            message: error.message,
            data: { code: error.code },
        }
    }
    return mapRpcError(error)
}

/** Construct a JSON-RPC 2.0 error response for the given identifier and runtime failure. */
export function errorResponse(id: RpcId, error: unknown): RpcResponse {
    return rpcErrorResponse(id, error, failure)
}

/** Construct a validated JSON-RPC 2.0 notification carrying one operational runtime event. */
export function eventNotification(event: RuntimeEvent): RuntimeEventNotification {
    const message = { jsonrpc: '2.0' as const, method: 'runtime.event' as const, params: event }
    return validate(notificationSchema, message, 'event', 'INTERNAL')
}

/** Validate an outgoing JSON-RPC 2.0 message or batch and serialize one JSON line. */
export function encode(message: Outbound): string {
    return encodeRpc(message as RpcWireMessage)
}
