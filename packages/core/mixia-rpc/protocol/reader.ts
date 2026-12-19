import type { Readable } from 'node:stream'

/** Default maximum size in UTF-8 bytes allowed for a single JSON Lines frame (16 MiB). */
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024

/**
 * Configures the bounded JSON Lines stream reader.
 * Oversized lines are discarded safely without unbounded memory growth.
 */
export interface LineReaderOptions {
    maxLineBytes?: number
    onLine: (line: string) => void
    onOversized: () => void
    onError?: (error: Error) => void
    signal?: AbortSignal
}

/** Controls a bounded line reader attached to a Node Readable stream. */
export interface LineReader {
    /** Pause reading from the underlying stream to apply backpressure. */
    pause(): void
    /** Resume reading from the underlying stream when downstream capacity returns. */
    resume(): void
    /** Detach listeners and stop delivering lines. */
    close(): void
    /** Resolves when the input stream ends, errors or is closed. */
    readonly closed: Promise<void>
}

/** Convert an incoming stream chunk into a UTF-8 Buffer for exact byte accounting. */
function toBuffer(chunk: unknown): Buffer {
    return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
}

/**
 * Read UTF-8 newline-delimited frames with a strict per-line byte limit.
 * Prevents unbounded buffering when an untrusted or malfunctioning peer omits newlines.
 */
export function createLineReader(input: Readable, options: LineReaderOptions): LineReader {
    const limit = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    let chunks: Buffer[] = []
    let bufferedBytes = 0
    let discarding = false
    let closedFlag = false
    /** Placeholder resolver replaced synchronously by the Promise executor below. */
    let resolveClosed: () => void = () => undefined
    const closed = new Promise<void>((resolve) => {
        resolveClosed = resolve
    })

    /** Emit one complete line without trailing carriage return when non-empty. */
    function emitCurrent() {
        const raw = Buffer.concat(chunks, bufferedBytes).toString('utf8')
        chunks = []
        bufferedBytes = 0
        const trimmed = raw.endsWith('\r') ? raw.slice(0, -1) : raw
        if (trimmed.trim()) {
            options.onLine(trimmed)
        }
    }

    /** Append a slice of bytes and trigger oversized discarding if the limit is exceeded. */
    function appendSlice(slice: Buffer) {
        if (!slice.length || discarding) {
            return
        }
        if (bufferedBytes + slice.length > limit) {
            chunks = []
            bufferedBytes = 0
            discarding = true
            options.onOversized()
            return
        }
        chunks.push(slice)
        bufferedBytes += slice.length
    }

    /** Finish a line boundary by either ending discard mode or emitting the buffered frame. */
    function finishLine() {
        if (discarding) {
            discarding = false
            return
        }
        emitCurrent()
    }

    /** Consume bytes from offset through the next newline or end of buffer and return the next offset. */
    function consumeSegment(buffer: Buffer, offset: number): number {
        const newline = buffer.indexOf(0x0a, offset)
        if (newline === -1) {
            appendSlice(buffer.subarray(offset))
            return buffer.length
        }
        appendSlice(buffer.subarray(offset, newline))
        finishLine()
        return newline + 1
    }

    /** Process one incoming chunk by scanning for newline delimiters. */
    function onData(raw: unknown) {
        if (closedFlag) {
            return
        }
        const buffer = toBuffer(raw)
        let offset = 0
        while (offset < buffer.length) {
            offset = consumeSegment(buffer, offset)
        }
    }

    /** Emit any trailing partial line when the stream ends normally. */
    function onEnd() {
        if (!closedFlag && !discarding && bufferedBytes > 0) {
            emitCurrent()
        }
        close()
    }

    /** Forward stream errors and settle the reader lifecycle. */
    function onError(error: Error) {
        options.onError?.(error)
        close()
    }

    /** Detach all listeners and settle the closed promise once. */
    function close() {
        if (closedFlag) {
            return
        }
        closedFlag = true
        chunks = []
        bufferedBytes = 0
        input.off('data', onData)
        input.off('end', onEnd)
        input.off('close', close)
        input.off('error', onError)
        options.signal?.removeEventListener('abort', close)
        resolveClosed()
    }

    input.on('data', onData)
    input.once('end', onEnd)
    input.once('close', close)
    input.on('error', onError)
    options.signal?.addEventListener('abort', close, { once: true })
    if (options.signal?.aborted) {
        close()
    }

    return {
        /** Pause reading from the underlying stream to apply backpressure. */
        pause: () => {
            input.pause()
        },
        /** Resume reading from the underlying stream when downstream capacity returns. */
        resume: () => {
            if (!closedFlag) {
                input.resume()
            }
        },
        close,
        closed,
    }
}
