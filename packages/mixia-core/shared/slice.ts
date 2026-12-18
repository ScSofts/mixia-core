import { check } from './errors.js'

const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })

/** Attach verified file source metadata to a bounded page without polluting its JSON payload. */
export const fileView = Symbol('fileView')

/** Detect a UTF-8 continuation byte so slicing never splits a multi-byte character. */
export function isContinuation(byte?: number) {
    return byte !== undefined && (byte & 192) === 128
}

/** Decode a UTF-8 buffer strictly, rejecting malformed byte sequences. */
export function decodeUtf8(data: Buffer) {
    return decoder.decode(data)
}

/** Count lines in text while treating CRLF, CR and LF uniformly. */
export function countLines(text: string) {
    if (!text) {
        return 0
    }
    const breaks = text.match(/\r\n|\r|\n/g)?.length ?? 0
    return breaks + (/[\r\n]$/.test(text) ? 0 : 1)
}

/** Find the byte offset after at most maxLines line endings inside the supplied byte slice. */
function findLineEnd(data: Buffer, end: number, maxLines: number) {
    let lines = 0
    const last = data.subarray(0, end).findIndex((byte, index) => {
        const newline = byte === 10 || (byte === 13 && data[index + 1] !== 10)
        return newline && ++lines === maxLines
    })
    if (last >= 0) {
        return last + 1
    }
    return end
}

/**
 * Slice a UTF-8 buffer from a validated byte offset within byte and line limits.
 * Preserves multi-byte character boundaries and reports the exact continuation offset.
 */
export function sliceBuffer(
    data: Buffer,
    start: number,
    maxBytes: number,
    maxLines: number,
    moreBytes = false,
) {
    check(start >= 0 && start <= data.length, 'Invalid byte offset')
    check(start === data.length || !isContinuation(data[start]), 'Offset inside a UTF-8 sequence')
    const tail = data.subarray(start)
    let end = Math.min(maxBytes, tail.length)
    while (end > 0 && isContinuation(tail[end])) {
        end--
    }
    if (end > 1 && tail[end - 1] === 13 && tail[end] === 10) {
        end--
    }
    end = findLineEnd(tail, end, maxLines)
    // An exact-size positional read may end inside a code point. Streaming decode
    // leaves the incomplete suffix for the next page without reading past the cap.
    const partial = moreBytes && end === tail.length
    const content = partial
        ? new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(tail, { stream: true })
        : decodeUtf8(tail.subarray(0, end))
    if (partial) {
        end = Buffer.byteLength(content)
    }
    return {
        content,
        offset: start,
        nextOffset: start + end,
        lines: countLines(content),
        truncated: moreBytes || start + end < data.length,
    }
}

/** Record the start offset of the next line when the current byte terminates a line. */
function pushLineStart(offsets: number[], data: Buffer, index: number) {
    const byte = data[index]
    if (byte === 10 || (byte === 13 && data[index + 1] !== 10)) {
        offsets.push(index + 1)
    }
}

/** Build a 0-based UTF-8 byte start offset table for each line, with total byte length appended. */
export function indexLines(data: Buffer) {
    if (!data.length) {
        return [0]
    }
    const offsets = [0]
    for (let index = 0; index < data.length; index++) {
        pushLineStart(offsets, data, index)
    }
    if (offsets.at(-1) !== data.length) {
        offsets.push(data.length)
    }
    return offsets
}

/** Narrow a binary-search range toward the line containing byteOffset. */
function stepSearch(
    offsets: readonly number[],
    byteOffset: number,
    low: number,
    high: number,
): [number, number] {
    const mid = Math.ceil((low + high) / 2)
    return offsets[mid]! <= byteOffset ? [mid, high] : [low, mid - 1]
}

/** Map a 0-based UTF-8 byte offset to its 1-based line number using a line offset table. */
export function lineAtOffset(offsets: readonly number[], byteOffset: number) {
    let low = 0
    let high = Math.max(0, offsets.length - 2)
    while (low < high) {
        ;[low, high] = stepSearch(offsets, byteOffset, low, high)
    }
    return low + 1
}
