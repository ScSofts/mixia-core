import type { Readable, Writable } from 'node:stream'
import type { Runtime } from 'mixia-core'
import { createRpcPeer } from 'mixia-rpc'
import { createApi } from './api/index.js'
import { eventNotification, failure } from './protocol/messages.js'

/**
 * Serve JSON-RPC 2.0 requests and notifications over JSON Lines until input closes,
 * server.drain completes or shutdown is requested.
 * Keep pending waits independent so heartbeats, approvals and cancellation remain available.
 * Drain replies and cancel remaining work before detaching from the streams.
 */
export async function cli(
    runtime: Runtime,
    initial: string,
    input: Readable = process.stdin,
    output: Writable = process.stdout,
    signal?: AbortSignal,
) {
    const peerRef: { current?: ReturnType<typeof createRpcPeer> } = {}
    const stop = new AbortController()
    const api = await createApi(runtime, initial, {
        /** Let the server.drain reply flush to stdout before closing the transport peer. */
        onDrained: () => {
            setImmediate(() => {
                void peerRef.current?.drain(1_000)
            })
        },
    })

    const peer = createRpcPeer({
        input,
        output,
        /** Forward validated JSON-RPC 2.0 requests to the local API dispatcher. */
        dispatch: (method, params) => api.dispatch(method, params),
        mapError: failure,
        localCapabilities: {
            peer: 'mixia-cli',
            version: '0.1.0',
            bidirectional: true,
            cancel: true,
            drain: true,
        },
        signal,
    })
    peerRef.current = peer

    /** Forward private-runtime activity as JSON-RPC 2.0 notifications until stopped. */
    async function events() {
        try {
            for await (const event of runtime.stream(stop.signal)) {
                const validated = eventNotification(event)
                peer?.notify(validated.method, validated.params as unknown as Record<string, unknown>)
            }
        } catch (error) {
            if (!stop.signal.aborted) {
                throw error
            }
        }
    }

    const activity = events()
    try {
        await Promise.race([peer.inputClosed, peer.closed])
    } finally {
        await api.close()
        await peer.drain(2_000)
        stop.abort()
        await activity
        await peer.close()
    }
}
