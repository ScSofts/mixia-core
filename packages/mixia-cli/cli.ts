import { createInterface } from 'node:readline'
import { once } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import type { Runtime } from 'mixia-core'
import { createApi } from './api/index.js'
import { encode, eventNotification, type Outbound } from './protocol/messages.js'
import { createReceiver } from './protocol/requests.js'

/**
 * Serve JSON-RPC 2.0 requests and notifications over JSON Lines until input closes or shutdown is requested.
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
    const api = await createApi(runtime, initial)
    const disconnected = new AbortController()

    /** Signal shutdown when the client can no longer receive responses. */
    const disconnect = () => disconnected.abort()
    output.once('error', disconnect)
    output.once('close', disconnect)
    const shutdown = signal ? AbortSignal.any([signal, disconnected.signal]) : disconnected.signal
    const lines = createInterface({ input, terminal: false, crlfDelay: Infinity, signal: shutdown })
    const stop = new AbortController()
    const { receive, settle } = createReceiver(api, send)

    /** Validate and write one JSON-RPC 2.0 message while the output is connected. */
    function send(message: Outbound) {
        if (!disconnected.signal.aborted) {
            output.write(encode(message))
        }
    }

    /** Wait for writable capacity unless shutdown interrupts the wait. */
    async function drain() {
        try {
            await once(output, 'drain', { signal: shutdown })
        } catch (error) {
            if (!shutdown.aborted) {
                throw error
            }
        }
    }

    /** Apply stream backpressure only when the output buffer is full. */
    async function flushOutput() {
        if (output.writableNeedDrain) {
            await drain()
        }
    }

    /** Ignore blank lines and stop accepting work during shutdown. */
    function handleLine(line: string) {
        if (line.trim() && !shutdown.aborted) {
            receive(line)
        }
    }

    /** Forward private-runtime activity as JSON-RPC 2.0 notifications until stopped. */
    async function events() {
        try {
            for await (const event of runtime.stream(stop.signal)) {
                send(eventNotification(event))
                await flushOutput()
            }
        } catch (error) {
            if (!stop.signal.aborted) {
                throw error
            }
        }
    }

    const activity = events()
    try {
        for await (const line of lines) {
            handleLine(line)
            await flushOutput()
        }
    } finally {
        lines.close()
        await api.close()
        await settle()
        stop.abort()
        await activity
        output.off('error', disconnect)
        output.off('close', disconnect)
    }
}
