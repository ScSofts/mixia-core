import type { Writable } from 'node:stream'
import { rpcError } from './errors.js'

/** Default maximum number of serialized lines queued in memory awaiting stream drain. */
export const DEFAULT_MAX_QUEUED_LINES = 1024

/**
 * Configures a bounded, backpressure-aware JSON Lines writer.
 * Notifies callers when high-water state changes so upstream readers can pause cleanly.
 */
export interface LineWriterOptions {
    maxQueuedLines?: number
    onBackpressure?: (paused: boolean) => void
    onDisconnect?: () => void
    signal?: AbortSignal
}

/** Controls bounded writes and drain synchronization on a Node Writable stream. */
export interface LineWriter {
    /** Enqueue one serialized line for output; returns false when downstream is backpressured. */
    write(line: string): boolean
    /** Wait until all queued lines have been written and flushed to the stream. */
    flush(): Promise<void>
    /** Detach listeners and reject future writes. */
    close(): void
    /** Report whether outbound writes are currently paused waiting for drain. */
    isBackpressured(): boolean
}

/** Write serialized lines with bounded queuing and cooperative stream backpressure. */
export function createLineWriter(output: Writable, options: LineWriterOptions = {}): LineWriter {
    const maxQueue = options.maxQueuedLines ?? DEFAULT_MAX_QUEUED_LINES
    const queue: string[] = []
    let waitingDrain = false
    let closedFlag = false
    const flushWaiters: (() => void)[] = []

    /** Resolve all pending flush promises once the queue and stream buffer are empty. */
    function notifyFlushed() {
        if (queue.length > 0 || waitingDrain) {
            return
        }
        while (flushWaiters.length > 0) {
            flushWaiters.shift()?.()
        }
    }

    /** Update backpressure state and notify the caller when it transitions. */
    function setBackpressure(paused: boolean) {
        if (waitingDrain === paused) {
            return
        }
        waitingDrain = paused
        options.onBackpressure?.(paused)
    }

    /** Write one frame directly to the underlying stream and record backpressure if needed. */
    function writeDirect(line: string): boolean {
        const ok = output.write(line)
        if (!ok) {
            setBackpressure(true)
        }
        return ok
    }

    /** Drain queued lines into the writable stream until empty or backpressured again. */
    function pump() {
        if (closedFlag) {
            return
        }
        while (queue.length > 0 && !waitingDrain) {
            writeDirect(queue.shift()!)
        }
        if (!waitingDrain) {
            notifyFlushed()
        }
    }

    /** Resume pumping after the underlying writable stream emits drain. */
    function onDrain() {
        setBackpressure(false)
        pump()
    }

    /** Mark the writer disconnected when the output stream closes or errors. */
    function disconnect() {
        close()
        options.onDisconnect?.()
    }

    /** Detach stream listeners, drop unsent queued frames and settle flush waiters. */
    function close() {
        if (closedFlag) {
            return
        }
        closedFlag = true
        queue.length = 0
        waitingDrain = false
        output.off('drain', onDrain)
        output.off('close', disconnect)
        output.off('error', disconnect)
        options.signal?.removeEventListener('abort', close)
        notifyFlushed()
    }

    /** Enqueue or immediately write a line while enforcing the maximum queue depth. */
    function write(line: string): boolean {
        if (closedFlag) {
            return false
        }
        if (!waitingDrain && queue.length === 0) {
            return writeDirect(line)
        }
        if (queue.length >= maxQueue) {
            throw rpcError('LIMIT', 'Outbound RPC queue full')
        }
        queue.push(line)
        return false
    }

    /** Wait until queued frames drain or the writer closes. */
    function flush(): Promise<void> {
        if (closedFlag || (queue.length === 0 && !waitingDrain)) {
            return Promise.resolve()
        }
        return new Promise<void>((resolve) => {
            flushWaiters.push(resolve)
        })
    }

    output.on('drain', onDrain)
    output.once('close', disconnect)
    output.once('error', disconnect)
    options.signal?.addEventListener('abort', close, { once: true })

    return {
        write,
        flush,
        close,
        /** Report whether outbound writes are currently paused waiting for drain. */
        isBackpressured: () => waitingDrain,
    }
}
