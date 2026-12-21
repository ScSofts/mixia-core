/** Bounded UTF-8 accumulator returned by createBoundedBuffer. */
export interface BoundedBuffer {
    /** Append bytes up to the configured cap, marking truncation when overflow occurs. */
    push(chunk: Buffer): void
    /** Report whether any bytes were dropped past the configured cap. */
    isTruncated(): boolean
    /** Decode collected bytes cleanly as UTF-8 text. */
    text(): string
}

/** Accumulate UTF-8 output chunks up to maxBytes while tracking truncation without unbounded RAM growth. */
export function createBoundedBuffer(maxBytes: number): BoundedBuffer {
    const chunks: Buffer[] = []
    let bytes = 0
    let truncated = false

    /** Append a chunk up to the remaining byte budget and ignore overflow bytes. */
    function push(chunk: Buffer) {
        if (bytes >= maxBytes) {
            truncated = true
            return
        }
        const remaining = maxBytes - bytes
        if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining))
            bytes = maxBytes
            truncated = true
            return
        }
        chunks.push(chunk)
        bytes += chunk.length
    }

    return {
        push,
        /** Report whether any bytes were dropped past the configured cap. */
        isTruncated: () => truncated,
        /** Decode collected bytes cleanly as UTF-8 text. */
        text: () => Buffer.concat(chunks, bytes).toString('utf8'),
    }
}

const HEADER_BYTES = 8

/**
 * Demultiplex Docker Engine's non-TTY attach/exec stream frames (8-byte header:
 * [streamType, 0, 0, 0, lengthBE32]) into separate bounded stdout and stderr buffers.
 */
export function createDockerStreamDemuxer(stdout: BoundedBuffer, stderr: BoundedBuffer) {
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0)

    /** Route one completed frame payload to stdout (1) or stderr (2). */
    function emitFrame(streamType: number, payload: Buffer) {
        if (streamType === 1) {
            stdout.push(payload)
            return
        }
        if (streamType === 2) {
            stderr.push(payload)
        }
    }

    /** Decode the next complete frame starting at offset, or return -1 when incomplete. */
    function readFrame(offset: number): number {
        if (pending.length - offset < HEADER_BYTES) {
            return -1
        }
        const streamType = pending[offset] ?? 0
        const frameLength = pending.readUInt32BE(offset + 4)
        const frameEnd = offset + HEADER_BYTES + frameLength
        if (frameEnd > pending.length) {
            return -1
        }
        emitFrame(streamType, pending.subarray(offset + HEADER_BYTES, frameEnd))
        return frameEnd
    }

    /** Consume an arbitrary network chunk and drain all complete multiplexed frames. */
    function write(chunk: Buffer) {
        if (chunk.length === 0) {
            return
        }
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
        let offset = 0
        let next = readFrame(offset)
        while (next >= 0) {
            offset = next
            next = readFrame(offset)
        }
        pending = offset === 0 ? pending : pending.subarray(offset)
    }

    /** Discard any trailing incomplete header on abrupt EOF while keeping decoded output intact. */
    function end() {
        pending = Buffer.alloc(0)
    }

    return { write, end }
}
