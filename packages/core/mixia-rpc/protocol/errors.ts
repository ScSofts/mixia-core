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

/** Maps symbolic Mixia error codes to their numeric JSON-RPC 2.0 counterparts. */
export const SYMBOLIC_RPC_CODES: Readonly<Record<string, number>> = {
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
 * Represents a structured RPC failure thrown by transport or method handlers.
 * Carries both a symbolic Mixia code and its JSON-RPC 2.0 integer code.
 */
export interface RpcFailure extends Error {
    readonly code: string
    readonly rpcCode: number
}

/** Maps an arbitrary thrown value into a sanitized JSON-RPC 2.0 error payload. */
export type ErrorMapper = (error: unknown) => RpcError

/** Resolve a numeric JSON-RPC 2.0 code for a symbolic Mixia error code. */
export function resolveRpcCode(code: string, fallback: number = RPC_ERRORS.SERVER_ERROR): number {
    return SYMBOLIC_RPC_CODES[code] ?? fallback
}

/** Construct a structured RPC failure with a symbolic code and optional numeric override. */
export function rpcError(code: string, message: string, numeric?: number): RpcFailure {
    const error = new Error(message) as RpcFailure & { code: string; rpcCode: number }
    error.name = 'RpcFailure'
    error.code = code
    error.rpcCode = numeric ?? resolveRpcCode(code)
    return error
}

/** Determine whether an unknown value is a structured RpcFailure instance. */
export function isRpcFailure(error: unknown): error is RpcFailure {
    return (
        error instanceof Error &&
        typeof (error as Partial<RpcFailure>).code === 'string' &&
        typeof (error as Partial<RpcFailure>).rpcCode === 'number'
    )
}

/** Assert a precondition and throw a structured RpcFailure when violated. */
export function checkRpc(condition: unknown, message: string, code = 'INVALID'): asserts condition {
    if (!condition) {
        throw rpcError(code, message)
    }
}

/** Convert an unknown failure into a sanitized JSON-RPC 2.0 error object. */
export function mapRpcError(error: unknown): RpcError {
    if (isRpcFailure(error)) {
        return { code: error.rpcCode, message: error.message, data: { code: error.code } }
    }
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { code: RPC_ERRORS.NOT_FOUND, message: 'Resource not found', data: { code: 'NOT_FOUND' } }
    }
    return { code: RPC_ERRORS.INTERNAL_ERROR, message: 'Request failed', data: { code: 'INTERNAL' } }
}

/** Convert a received JSON-RPC 2.0 error response object into a structured RpcFailure. */
export function fromRpcError(error: RpcError): RpcFailure {
    const code = error.data?.code ?? 'SERVER_ERROR'
    return rpcError(code, error.message, error.code)
}
