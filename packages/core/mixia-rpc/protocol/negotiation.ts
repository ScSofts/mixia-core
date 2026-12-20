import { z } from 'zod'
import { DEFAULT_MAX_LINE_BYTES } from './framing.js'

/** Method name for optional JSON-RPC 2.0 capability negotiation. */
export const RPC_HELLO_METHOD = 'rpc.hello'

/** Notification name for cooperative cancellation of an active request ID. */
export const RPC_CANCEL_METHOD = 'rpc.cancel'

/** Default maximum number of concurrent in-flight inbound requests per peer. */
export const DEFAULT_MAX_IN_FLIGHT = 256

/**
 * Describes negotiated capabilities and bounds between two Mixia JSON-RPC 2.0 peers.
 * Peers that never exchange rpc.hello operate with safe local defaults.
 */
export interface RpcCapabilities {
    protocol: '1.0'
    peer: string
    version: string
    bidirectional: boolean
    cancel: boolean
    drain: boolean
    max_line_bytes: number
    max_in_flight: number
}

/** Validates an rpc.hello request or response capabilities object. */
export const capabilitiesSchema = z.strictObject({
    protocol: z.literal('1.0'),
    peer: z.string().min(1),
    version: z.string().min(1),
    bidirectional: z.boolean(),
    cancel: z.boolean(),
    drain: z.boolean(),
    max_line_bytes: z.int().positive(),
    max_in_flight: z.int().positive(),
})

/** Validates parameters for an rpc.cancel notification targeting a non-null request ID. */
export const cancelParamsSchema = z.strictObject({
    id: z.union([z.string(), z.int()]),
})

/** Construct a complete local RpcCapabilities object by applying optional overrides. */
export function defaultCapabilities(overrides: Partial<RpcCapabilities> = {}): RpcCapabilities {
    return {
        protocol: '1.0',
        peer: overrides.peer ?? 'mixia-rpc',
        version: overrides.version ?? '0.1.0',
        bidirectional: overrides.bidirectional ?? true,
        cancel: overrides.cancel ?? true,
        drain: overrides.drain ?? true,
        max_line_bytes: overrides.max_line_bytes ?? DEFAULT_MAX_LINE_BYTES,
        max_in_flight: overrides.max_in_flight ?? DEFAULT_MAX_IN_FLIGHT,
    }
}

/** Compute effective session capabilities as the intersection of local and remote limits. */
export function intersectCapabilities(local: RpcCapabilities, remote: RpcCapabilities): RpcCapabilities {
    return {
        protocol: '1.0',
        peer: remote.peer,
        version: remote.version,
        bidirectional: local.bidirectional && remote.bidirectional,
        cancel: local.cancel && remote.cancel,
        drain: local.drain && remote.drain,
        max_line_bytes: Math.min(local.max_line_bytes, remote.max_line_bytes),
        max_in_flight: Math.min(local.max_in_flight, remote.max_in_flight),
    }
}
