import { fromRpcError, rpcError } from './errors.js'
import { encode, requestMessage, type RpcResponse } from './messages.js'

/** Per-call options controlling timeout and cooperative cancellation on outbound RPC calls. */
export interface RpcCallOptions {
    timeoutMs?: number
    signal?: AbortSignal
}

/** Race a promise against a bounded timeout in milliseconds. */
export async function withDeadline(task: Promise<void>, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref()
    })
    try {
        await Promise.race([task, timeout])
    } finally {
        if (timer) {
            clearTimeout(timer)
        }
    }
}

interface OutboundPending {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    cleanup: () => void
}

/** Configures outbound JSON-RPC 2.0 request correlation, deadlines and cancellation hooks. */
export interface OutboundTrackerOptions {
    writeLine: (line: string) => void
    isClosed: () => boolean
    canCancel: () => boolean
    sendCancel: (id: string) => void
}

/** Track pending outbound JSON-RPC 2.0 calls with isolated IDs, deadlines and abort signals. */
export function createOutboundTracker(options: OutboundTrackerOptions) {
    const pending = new Map<string, OutboundPending>()
    let nextId = 1

    /** Reject every still-pending outbound call when the transport disconnects or closes. */
    function failAll(error: Error) {
        for (const [id, entry] of pending.entries()) {
            pending.delete(id)
            entry.cleanup()
            entry.reject(error)
        }
    }

    /** Settle one pending outbound request using a validated response envelope. */
    function deliver(response: RpcResponse) {
        if (typeof response.id !== 'string') {
            return
        }
        const entry = pending.get(response.id)
        if (!entry) {
            return
        }
        pending.delete(response.id)
        entry.cleanup()
        if ('error' in response) {
            entry.reject(fromRpcError(response.error))
            return
        }
        entry.resolve(response.result)
    }

    /** Send an outbound JSON-RPC 2.0 request and resolve when its matching response arrives. */
    function call<T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        callOptions: RpcCallOptions = {},
    ): Promise<T> {
        if (options.isClosed()) {
            return Promise.reject(rpcError('CANCELLED', 'RPC peer is closed'))
        }
        if (callOptions.signal?.aborted) {
            return Promise.reject(rpcError('CANCELLED', 'RPC call cancelled'))
        }
        const id = 'rpc-' + String(nextId++)
        return new Promise<T>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined

            /** Reject this call once and notify remote cancellation if negotiated. */
            function abortCall(code: string, message: string) {
                const entry = pending.get(id)
                if (!entry) {
                    return
                }
                pending.delete(id)
                entry.cleanup()
                if (options.canCancel() && !options.isClosed()) {
                    options.sendCancel(id)
                }
                entry.reject(rpcError(code, message))
            }

            /** Forward AbortSignal cancellation to abortCall. */
            function onAbort() {
                abortCall('CANCELLED', 'RPC call cancelled')
            }

            /** Detach timeout and abort listeners after settlement. */
            function cleanup() {
                if (timer) {
                    clearTimeout(timer)
                }
                callOptions.signal?.removeEventListener('abort', onAbort)
            }

            if (callOptions.timeoutMs !== undefined) {
                timer = setTimeout(() => {
                    abortCall('TIMEOUT', 'RPC call timed out')
                }, callOptions.timeoutMs)
                timer.unref()
            }
            callOptions.signal?.addEventListener('abort', onAbort, { once: true })
            pending.set(id, {
                resolve: resolve as (value: unknown) => void,
                reject,
                cleanup,
            })
            try {
                options.writeLine(encode(requestMessage(id, method, params)))
            } catch (error) {
                pending.delete(id)
                cleanup()
                reject(error instanceof Error ? error : rpcError('INTERNAL', 'Failed to send RPC call'))
            }
        })
    }

    return { call, deliver, failAll }
}
