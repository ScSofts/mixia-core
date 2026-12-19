import type { Readable, Writable } from 'node:stream'
import { createDispatcher, type DispatchHandler } from './dispatcher.js'
import { isRpcFailure, mapRpcError, rpcError, type ErrorMapper } from './errors.js'
import { createLineReader, createLineWriter } from './framing.js'
import {
    decode,
    encode,
    errorResponse,
    isResponseCandidate,
    notificationMessage,
    parseResponse,
    type RpcWireMessage,
} from './messages.js'
import {
    cancelParamsSchema,
    capabilitiesSchema,
    defaultCapabilities,
    intersectCapabilities,
    RPC_CANCEL_METHOD,
    RPC_HELLO_METHOD,
    type RpcCapabilities,
} from './negotiation.js'
import { createOutboundTracker, withDeadline, type RpcCallOptions } from './outbound.js'

/** Re-export outbound call option types for peer callers. */
export type { RpcCallOptions }

/** Configures a bidirectional JSON-RPC 2.0 peer over Node streams. */
export interface RpcPeerOptions {
    input: Readable
    output: Writable
    dispatch: DispatchHandler
    onNotification?: (method: string, params: Record<string, unknown>) => void
    onError?: (error: Error) => void
    mapError?: ErrorMapper
    localCapabilities?: Partial<RpcCapabilities>
    maxLineBytes?: number
    maxInFlight?: number
    maxQueuedLines?: number
    signal?: AbortSignal
}

/**
 * Bidirectional JSON-RPC 2.0 JSON Lines peer supporting concurrent out-of-order calls,
 * notifications, capability negotiation, per-call deadlines, cancellation and graceful drain.
 */
export interface RpcPeer {
    /** Invoke a method on the remote peer and resolve with its typed result. */
    call<T = unknown>(method: string, params?: Record<string, unknown>, options?: RpcCallOptions): Promise<T>
    /** Send a fire-and-forget JSON-RPC 2.0 notification to the remote peer. */
    notify(method: string, params?: Record<string, unknown>): void
    /** Negotiate capabilities with the remote peer; returns null if remote is legacy without rpc.hello. */
    hello(options?: RpcCallOptions): Promise<RpcCapabilities | null>
    /** Return the current effective capabilities for this peer connection. */
    capabilities(): RpcCapabilities
    /** Stop accepting new inbound requests, wait for in-flight work up to timeoutMs, then close. */
    drain(timeoutMs?: number): Promise<void>
    /** Immediately close transport streams and reject any remaining pending outbound calls. */
    close(): Promise<void>
    /** Resolves when the input stream ends or closes (outbound calls fail, inbound replies may still flush). */
    readonly inputClosed: Promise<void>
    /** Resolves once the peer's transport streams have closed and cleanup finished. */
    readonly closed: Promise<void>
}

/** Create a bidirectional JSON-RPC 2.0 peer over newline-delimited UTF-8 streams. */
export function createRpcPeer(options: RpcPeerOptions): RpcPeer {
    const local = defaultCapabilities({
        ...options.localCapabilities,
        max_line_bytes: options.maxLineBytes ?? options.localCapabilities?.max_line_bytes,
        max_in_flight: options.maxInFlight ?? options.localCapabilities?.max_in_flight,
    })
    let negotiated: RpcCapabilities = local
    const mapError = options.mapError ?? mapRpcError
    let closedFlag = false
    let closingPromise: Promise<void> | undefined
    /** Placeholder resolver replaced synchronously by the Promise executor below. */
    let resolveClosed: () => void = () => undefined
    const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve
    })

    /** Safely serialize and write one JSON-RPC 2.0 wire payload. */
    function send(message: RpcWireMessage) {
        if (closedFlag) {
            return
        }
        try {
            writer.write(encode(message))
        } catch (error) {
            options.onError?.(error instanceof Error ? error : new Error('Failed to write RPC frame'))
        }
    }

    /** Send a fire-and-forget JSON-RPC 2.0 notification. */
    function notify(method: string, params?: Record<string, unknown>) {
        if (!closedFlag) {
            send(notificationMessage(method, params))
        }
    }

    /** Validate incoming rpc.hello capabilities, update session limits and return local caps. */
    function acceptHello(params: Record<string, unknown>) {
        const parsed = capabilitiesSchema.safeParse(params)
        if (!parsed.success) {
            throw rpcError('INVALID', 'Invalid rpc.hello capabilities')
        }
        negotiated = intersectCapabilities(local, parsed.data)
        return local
    }

    /** Route incoming rpc.hello negotiation or delegate regular methods to the caller's handler. */
    function handleDispatch(
        method: string,
        params: Record<string, unknown>,
        context: { signal: AbortSignal; notification: boolean },
    ) {
        if (method === RPC_HELLO_METHOD) {
            return acceptHello(params)
        }
        return options.dispatch(method, params, context)
    }

    /** Abort an in-flight inbound call when an rpc.cancel notification names a valid ID. */
    function acceptCancel(params: Record<string, unknown>) {
        const parsed = cancelParamsSchema.safeParse(params)
        if (parsed.success) {
            dispatcher.cancel(parsed.data.id)
        }
        return true
    }

    /** Handle rpc.cancel notifications internally and forward other notifications to the observer. */
    function handleNotification(method: string, params: Record<string, unknown>): boolean {
        if (method === RPC_CANCEL_METHOD) {
            return acceptCancel(params)
        }
        if (options.onNotification) {
            options.onNotification(method, params)
            return true
        }
        return false
    }

    const dispatcher = createDispatcher({
        dispatch: handleDispatch,
        send,
        mapError,
        maxInFlight: local.max_in_flight,
        onNotification: handleNotification,
    })

    const writer = createLineWriter(options.output, {
        maxQueuedLines: options.maxQueuedLines,
        /** Pause inbound reading while the output stream is backpressured. */
        onBackpressure: (paused) => {
            if (paused) {
                reader.pause()
                return
            }
            reader.resume()
        },
        /** Close the peer when the output stream disconnects. */
        onDisconnect: () => {
            void close()
        },
        signal: options.signal,
    })

    const outbound = createOutboundTracker({
        /** Forward one serialized request frame to the bounded writer. */
        writeLine: (line) => {
            writer.write(line)
        },
        /** Report whether the peer has started closing. */
        isClosed: () => closedFlag,
        /** Report whether cooperative rpc.cancel notifications were negotiated. */
        canCancel: () => negotiated.cancel,
        /** Send an rpc.cancel notification targeting the given outbound ID. */
        sendCancel: (id) => notify(RPC_CANCEL_METHOD, { id }),
    })

    /** Inspect a decoded array to handle either inbound response batches or request batches. */
    function handleArray(entries: unknown[]) {
        if (entries.length > 0 && entries.every(isResponseCandidate)) {
            entries.forEach((entry) => outbound.deliver(parseResponse(entry)))
            return
        }
        dispatcher.receiveValue(entries)
    }

    /** Decode one complete incoming line and route responses or requests accordingly. */
    function handleLine(line: string) {
        try {
            const decoded = decode(line)
            if (Array.isArray(decoded)) {
                handleArray(decoded)
                return
            }
            if (isResponseCandidate(decoded)) {
                outbound.deliver(parseResponse(decoded))
                return
            }
            dispatcher.receiveValue(decoded)
        } catch (error) {
            send(errorResponse(null, error, mapError))
        }
    }

    const reader = createLineReader(options.input, {
        maxLineBytes: local.max_line_bytes,
        onLine: handleLine,
        /** Reject frames exceeding maxLineBytes with a structured LIMIT error. */
        onOversized: () => {
            send(errorResponse(null, rpcError('LIMIT', 'RPC frame exceeds maximum line size'), mapError))
        },
        onError: options.onError,
        signal: options.signal,
    })

    /** Negotiate capabilities with the remote peer, gracefully falling back on legacy servers. */
    async function hello(callOptions?: RpcCallOptions): Promise<RpcCapabilities | null> {
        try {
            const raw = await outbound.call<unknown>(
                RPC_HELLO_METHOD,
                local as unknown as Record<string, unknown>,
                callOptions,
            )
            const remote = capabilitiesSchema.parse(raw)
            negotiated = intersectCapabilities(local, remote)
            return negotiated
        } catch (error) {
            if (isRpcFailure(error) && error.rpcCode === -32601) {
                return null
            }
            throw error
        }
    }

    /** Stop accepting new inbound requests, wait for in-flight work to finish, then close. */
    async function drain(timeoutMs = 10_000): Promise<void> {
        dispatcher.beginDrain()
        await withDeadline(
            dispatcher.settle().then(() => writer.flush()),
            timeoutMs,
        )
        await close()
    }

    /** Shut down streams and fail any remaining pending calls cleanly. */
    function close(): Promise<void> {
        if (closingPromise) {
            return closingPromise
        }
        closedFlag = true
        closingPromise = (async () => {
            dispatcher.beginDrain()
            dispatcher.abortAll()
            outbound.failAll(rpcError('CANCELLED', 'RPC connection closed'))
            reader.close()
            await writer.flush()
            writer.close()
            resolveClosed()
        })()
        return closingPromise
    }

    const inputClosed = reader.closed.then(() => {
        outbound.failAll(rpcError('CANCELLED', 'RPC input stream closed'))
    })

    options.signal?.addEventListener(
        'abort',
        () => {
            void close()
        },
        { once: true },
    )

    return {
        call: outbound.call,
        notify,
        hello,
        /** Return the current effective capabilities for this connection. */
        capabilities: () => negotiated,
        drain,
        close,
        inputClosed,
        closed,
    }
}
