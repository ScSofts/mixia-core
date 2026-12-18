import { check, isRuntimeError, runtimeError } from 'mixia-core'
import type { createApi } from '../api/index.js'
import {
    decode,
    errorResponse,
    inspectId,
    parseRequest,
    resultResponse,
    type Outbound,
    type ParsedRequest,
    type PendingId,
    type RpcId,
    type RpcResponse,
} from './messages.js'

type PendingReply = RpcResponse | undefined | Promise<RpcResponse | undefined>

/** Check whether a response value is defined so notification omissions can be filtered cleanly. */
function isResponse(value: RpcResponse | undefined): value is RpcResponse {
    return value !== undefined
}

/** Enforce named object parameters for Mixia methods while treating positional arrays as -32602. */
function namedParams(params: Record<string, unknown> | unknown[]) {
    if (Array.isArray(params)) {
        throw runtimeError('INVALID', 'Named parameters object required')
    }
    return params
}

/** Track JSON-RPC 2.0 requests, notifications and batches without blocking concurrent lines. */
export function createReceiver(
    api: Awaited<ReturnType<typeof createApi>>,
    send: (message: Outbound) => void,
) {
    const activeIds = new Set<PendingId>()
    const inFlight = new Set<Promise<void>>()

    /** Register an asynchronous job so shutdown waits for its reply or cleanup. */
    function track(job: Promise<void>) {
        inFlight.add(job)
        void job.finally(() => inFlight.delete(job))
    }

    /** Reserve a non-null request ID and reject collisions with pending operations. */
    function reserve(id: RpcId) {
        if (id === null) {
            return
        }
        check(!activeIds.has(id), 'Request ID already in use', 'DUPLICATE_ID')
        activeIds.add(id)
    }

    /** Release a reserved request ID once its response settles. */
    function release(id: RpcId) {
        if (id !== null) {
            activeIds.delete(id)
        }
    }

    /** Execute a validated notification and suppress both results and errors per JSON-RPC 2.0. */
    function invokeNotification(method: string, params: Record<string, unknown> | unknown[]) {
        try {
            const result = api.dispatch(method, namedParams(params))
            if (result instanceof Promise) {
                track(
                    result.then(
                        () => undefined,
                        () => undefined,
                    ),
                )
            }
        } catch {
            return undefined
        }
        return undefined
    }

    /** Execute a validated request and preserve its ID reservation until async work completes. */
    function invokeRequest(
        id: RpcId,
        method: string,
        params: Record<string, unknown> | unknown[],
    ): PendingReply {
        reserve(id)
        try {
            const result = api.dispatch(method, namedParams(params))
            if (!(result instanceof Promise)) {
                release(id)
                return resultResponse(id, result)
            }
            // Keep the input stream available for heartbeats and permission decisions during waits.
            return result
                .then(
                    (value) => resultResponse(id, value),
                    (error) => errorResponse(id, error),
                )
                .finally(() => release(id))
        } catch (error) {
            release(id)
            return errorResponse(id, error)
        }
    }

    /** Route a validated request or notification to its handler. */
    function invoke(parsed: ParsedRequest): PendingReply {
        if (parsed.notification) {
            return invokeNotification(parsed.method, parsed.params)
        }
        return invokeRequest(parsed.id, parsed.method, parsed.params)
    }

    /** Produce an error response while keeping duplicate IDs from colliding with active waits. */
    function invalidError(id: RpcId, error: unknown) {
        const target = isRuntimeError(error) && error.code === 'DUPLICATE_ID' ? null : id
        return errorResponse(target, error)
    }

    /** Validate and dispatch one JSON-RPC 2.0 element, returning a response or promise when needed. */
    function evaluate(input: unknown): PendingReply {
        const id = inspectId(input)
        try {
            return invoke(parseRequest(input))
        } catch (error) {
            return invalidError(id, error)
        }
    }

    /** Send one response object when present, skipping silent notification results. */
    function sendIfPresent(response: RpcResponse | undefined) {
        if (response) {
            send(response)
        }
    }

    /** Send a batch response array only when at least one request produced a reply. */
    function sendBatch(settled: (RpcResponse | undefined)[]) {
        const responses = settled.filter(isResponse)
        if (responses.length) {
            send(responses)
        }
    }

    /** Emit a single response once settled, omitting output for notifications. */
    function deliverSingle(reply: PendingReply) {
        if (reply instanceof Promise) {
            track(reply.then(sendIfPresent))
            return
        }
        sendIfPresent(reply)
    }

    /** Emit a non-empty JSON-RPC 2.0 batch response array once all entries settle. */
    function deliverBatch(entries: unknown[]) {
        if (!entries.length) {
            send(errorResponse(null, runtimeError('INVALID_REQUEST', 'Invalid Request')))
            return
        }
        const replies = entries.map(evaluate)
        if (replies.some((item) => item instanceof Promise)) {
            track(Promise.all(replies).then(sendBatch))
            return
        }
        sendBatch(replies as (RpcResponse | undefined)[])
    }

    /** Decode and route one JSON-RPC 2.0 line while isolating errors from later requests. */
    function receive(line: string) {
        try {
            const input = decode(line)
            if (Array.isArray(input)) {
                return deliverBatch(input)
            }
            deliverSingle(evaluate(input))
        } catch (error) {
            send(errorResponse(null, error))
        }
    }

    return {
        receive,
        /** Wait for every outstanding reply and notification task before closing stdout. */
        settle: () => Promise.all(inFlight),
    }
}
