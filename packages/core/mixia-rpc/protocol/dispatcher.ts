import { checkRpc, isRpcFailure, mapRpcError, rpcError, type ErrorMapper } from './errors.js'
import {
    decode,
    errorResponse,
    inspectId,
    namedParams,
    parseRequest,
    resultResponse,
    type ParsedRequest,
    type PendingId,
    type RpcId,
    type RpcResponse,
    type RpcWireMessage,
} from './messages.js'
import { DEFAULT_MAX_IN_FLIGHT } from './negotiation.js'

type PendingReply = RpcResponse | undefined | Promise<RpcResponse | undefined>

/** Context passed to inbound JSON-RPC 2.0 request and notification handlers. */
export interface DispatchContext {
    signal: AbortSignal
    notification: boolean
}

/** Executes one validated JSON-RPC 2.0 method invocation and returns its result or a promise. */
export type DispatchHandler = (
    method: string,
    params: Record<string, unknown>,
    context: DispatchContext,
) => unknown

/** Configures an inbound JSON-RPC 2.0 dispatcher with concurrency and drain controls. */
export interface DispatcherOptions {
    dispatch: DispatchHandler
    send: (message: RpcWireMessage) => void
    mapError?: ErrorMapper
    maxInFlight?: number
    onNotification?: (method: string, params: Record<string, unknown>) => boolean | void
}

/** Routes validated JSON-RPC 2.0 requests, notifications and batches concurrently. */
export interface Dispatcher {
    /** Decode and route one UTF-8 JSON line while isolating parse errors. */
    receive(line: string): void
    /** Route an already decoded JSON value (request, notification or batch array). */
    receiveValue(input: unknown): void
    /** Abort the cancellation signal for an active non-null request ID, if present. */
    cancel(id: PendingId): boolean
    /** Reject subsequent requests with BUSY while existing operations finish. */
    beginDrain(): void
    /** Abort every active inbound request controller during forced shutdown. */
    abortAll(): void
    /** Wait for every outstanding reply and notification task to settle. */
    settle(): Promise<void>
    /** Return the current count of active asynchronous jobs. */
    activeCount(): number
}

/** Check whether a response value is defined so notification omissions can be filtered cleanly. */
function isResponse(value: RpcResponse | undefined): value is RpcResponse {
    return value !== undefined
}

/** Track inbound JSON-RPC 2.0 requests, notifications, batches, cancellation and concurrency bounds. */
export function createDispatcher(options: DispatcherOptions): Dispatcher {
    const mapError = options.mapError ?? mapRpcError
    const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT
    const activeIds = new Set<PendingId>()
    const controllers = new Map<PendingId, AbortController>()
    const inFlight = new Set<Promise<void>>()
    let draining = false

    /** Register an asynchronous job so shutdown and drain wait for its settlement. */
    function track(job: Promise<void>) {
        inFlight.add(job)
        void job.finally(() => {
            inFlight.delete(job)
        })
    }

    /** Reserve a non-null request ID and enforce drain and concurrency limits. */
    function reserve(id: RpcId): AbortController {
        checkRpc(!draining, 'Server is draining', 'BUSY')
        checkRpc(inFlight.size < maxInFlight, 'Too many concurrent RPC requests', 'LIMIT')
        const controller = new AbortController()
        if (id === null) {
            return controller
        }
        checkRpc(!activeIds.has(id), 'Request ID already in use', 'DUPLICATE_ID')
        activeIds.add(id)
        controllers.set(id, controller)
        return controller
    }

    /** Release a reserved request ID and its cancellation controller once settled. */
    function release(id: RpcId) {
        if (id !== null) {
            activeIds.delete(id)
            controllers.delete(id)
        }
    }

    /** Execute a validated notification and suppress both results and errors per JSON-RPC 2.0. */
    function invokeNotification(method: string, params: Record<string, unknown> | unknown[]) {
        try {
            const named = namedParams(params)
            if (options.onNotification?.(method, named) === true) {
                return undefined
            }
            if (draining || inFlight.size >= maxInFlight) {
                return undefined
            }
            const controller = new AbortController()
            const result = options.dispatch(method, named, {
                signal: controller.signal,
                notification: true,
            })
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
        const controller = reserve(id)
        try {
            const result = options.dispatch(method, namedParams(params), {
                signal: controller.signal,
                notification: false,
            })
            if (!(result instanceof Promise)) {
                release(id)
                return resultResponse(id, result)
            }
            return result
                .then(
                    (value) => resultResponse(id, value),
                    (error) => errorResponse(id, error, mapError),
                )
                .finally(() => release(id))
        } catch (error) {
            release(id)
            return errorResponse(id, error, mapError)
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
    function invalidError(id: RpcId, error: unknown): RpcResponse {
        const duplicate = isRpcFailure(error) && error.code === 'DUPLICATE_ID'
        return errorResponse(duplicate ? null : id, error, mapError)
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
            options.send(response)
        }
    }

    /** Send a batch response array only when at least one request produced a reply. */
    function sendBatch(settled: (RpcResponse | undefined)[]) {
        const responses = settled.filter(isResponse)
        if (responses.length) {
            options.send(responses)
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
            options.send(errorResponse(null, rpcError('INVALID_REQUEST', 'Invalid Request'), mapError))
            return
        }
        const replies = entries.map(evaluate)
        if (replies.some((item) => item instanceof Promise)) {
            track(Promise.all(replies).then(sendBatch))
            return
        }
        sendBatch(replies as (RpcResponse | undefined)[])
    }

    /** Route a decoded JSON value as either a batch or a single message. */
    function receiveValue(input: unknown) {
        if (Array.isArray(input)) {
            deliverBatch(input)
            return
        }
        deliverSingle(evaluate(input))
    }

    /** Decode and route one JSON-RPC 2.0 line while isolating parse errors. */
    function receive(line: string) {
        try {
            receiveValue(decode(line))
        } catch (error) {
            options.send(errorResponse(null, error, mapError))
        }
    }

    /** Abort an in-flight inbound request by its non-null ID when present. */
    function cancel(id: PendingId): boolean {
        const controller = controllers.get(id)
        if (!controller) {
            return false
        }
        controller.abort()
        return true
    }

    /** Abort every active inbound request controller. */
    function abortAll() {
        for (const controller of controllers.values()) {
            controller.abort()
        }
    }

    return {
        receive,
        receiveValue,
        cancel,
        /** Reject subsequent requests with BUSY while existing operations finish. */
        beginDrain: () => {
            draining = true
        },
        abortAll,
        /** Wait for every outstanding reply and notification task to settle. */
        settle: async () => {
            await Promise.all([...inFlight])
        },
        /** Return the current count of active asynchronous jobs. */
        activeCount: () => inFlight.size,
    }
}
