import type { FileHandle } from 'node:fs/promises'
import { check } from '../../common.js'
import { decodeUtf8 } from '../../shared/slice.js'

const CHUNK_BYTES = 64 * 1024

interface SeekState {
    line: number
    pendingCr: boolean
    found?: number
}

interface LineStreamState {
    lineNumber: number
    lineStartByte: number
    parts: Buffer[]
    pendingCr: boolean
}

/** Check whether a trailing carriage return from the previous chunk reached targetLine. */
function resolvePendingSeekCr(
    chunk: Buffer,
    pos: number,
    size: number,
    targetLine: number,
    state: SeekState,
) {
    if (!state.pendingCr) {
        return 0
    }
    state.pendingCr = false
    const isCrlf = chunk[0] === 10
    const nextOffset = isCrlf ? pos + 1 : pos
    state.line++
    if (state.line === targetLine && nextOffset < size) {
        state.found = nextOffset
    }
    return isCrlf ? 1 : 0
}

/** Inspect one byte for LF or standalone CR and record targetLine's byte offset when reached. */
function checkSeekByte(
    chunk: Buffer,
    count: number,
    pos: number,
    size: number,
    index: number,
    targetLine: number,
    state: SeekState,
) {
    const byte = chunk[index]
    if (byte === 13 && index + 1 === count) {
        state.pendingCr = true
        return
    }
    const isLineEnd = byte === 10 || (byte === 13 && chunk[index + 1] !== 10)
    if (!isLineEnd) {
        return
    }
    state.line++
    const nextOffset = pos + index + 1
    if (state.line === targetLine && nextOffset < size) {
        state.found = nextOffset
    }
}

/** Scan one chunk sequentially until targetLine is reached or the chunk ends. */
function scanChunkForLine(
    chunk: Buffer,
    count: number,
    pos: number,
    size: number,
    targetLine: number,
    state: SeekState,
) {
    let index = resolvePendingSeekCr(chunk, pos, size, targetLine, state)
    while (index < count && state.found === undefined && state.line < targetLine) {
        checkSeekByte(chunk, count, pos, size, index, targetLine, state)
        index++
    }
}

/** Stream fixed-size chunks to locate the 0-based UTF-8 byte offset of a 1-based line number. */
export async function seekLineOffset(fd: FileHandle, size: number, targetLine: number, signal?: AbortSignal) {
    if (targetLine === 1) {
        return 0
    }
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, size)))
    const state: SeekState = { line: 1, pendingCr: false }
    let pos = 0
    while (pos < size && state.found === undefined && state.line < targetLine) {
        signal?.throwIfAborted()
        const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - pos), pos)
        check(bytesRead > 0, 'File changed during read', 'CONFLICT')
        scanChunkForLine(buffer, bytesRead, pos, size, targetLine, state)
        pos += bytesRead
    }
    check(state.found !== undefined, 'Line out of range')
    return state.found
}

/** Decode any buffered fragments plus the final slice of a completed line and invoke onLine. */
function emitLine(
    state: LineStreamState,
    tail: Buffer,
    nextStartByte: number,
    onLine: (line: string, lineNumber: number, startByte: number) => void,
) {
    const raw = state.parts.length ? Buffer.concat([...state.parts, tail]) : tail
    state.parts = []
    state.lineNumber++
    const startByte = state.lineStartByte
    state.lineStartByte = nextStartByte
    onLine(decodeUtf8(raw), state.lineNumber, startByte)
}

/** Locate the next CR or LF byte inside a chunk from start up to count, or -1 if absent. */
function findBreak(chunk: Buffer, start: number, count: number) {
    const lf = chunk.indexOf(10, start)
    const cr = chunk.indexOf(13, start)
    const lfIn = lf >= 0 && lf < count ? lf : -1
    const crIn = cr >= 0 && cr < count ? cr : -1
    if (lfIn < 0) {
        return crIn
    }
    if (crIn < 0) {
        return lfIn
    }
    return Math.min(lfIn, crIn)
}

/** Consume a leading LF when the previous chunk ended with CR and return the chunk start offset. */
function consumePendingCr(chunk: Buffer, pos: number, state: LineStreamState) {
    if (!state.pendingCr) {
        return 0
    }
    state.pendingCr = false
    if (chunk[0] !== 10) {
        return 0
    }
    state.lineStartByte = pos + 1
    return 1
}

/** Emit one line ending at breakIndex and return the next unread cursor position in chunk. */
function advancePastBreak(
    chunk: Buffer,
    count: number,
    pos: number,
    cursor: number,
    breakIndex: number,
    state: LineStreamState,
    onLine: (line: string, lineNumber: number, startByte: number) => void,
) {
    const isCr = chunk[breakIndex] === 13
    const isCrlf = isCr && breakIndex + 1 < count && chunk[breakIndex + 1] === 10
    const nextCursor = breakIndex + (isCrlf ? 2 : 1)
    state.pendingCr = isCr && breakIndex + 1 === count
    emitLine(state, chunk.subarray(cursor, breakIndex), pos + nextCursor, onLine)
    return nextCursor
}

/** Split one chunk into complete lines while retaining any trailing incomplete line bytes. */
function processLineChunk(
    chunk: Buffer,
    count: number,
    pos: number,
    state: LineStreamState,
    onLine: (line: string, lineNumber: number, startByte: number) => void,
) {
    let cursor = consumePendingCr(chunk, pos, state)
    let breakIndex = findBreak(chunk, cursor, count)
    while (breakIndex >= 0) {
        cursor = advancePastBreak(chunk, count, pos, cursor, breakIndex, state, onLine)
        breakIndex = findBreak(chunk, cursor, count)
    }
    if (cursor < count) {
        state.parts.push(Buffer.from(chunk.subarray(cursor, count)))
    }
}

/** Stream a file line by line in fixed-size chunks and return the total observed line count. */
export async function streamLines(
    fd: FileHandle,
    size: number,
    onLine: (line: string, lineNumber: number, startByte: number) => void,
    signal?: AbortSignal,
) {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, size)))
    const state: LineStreamState = { lineNumber: 0, lineStartByte: 0, parts: [], pendingCr: false }
    let pos = 0
    while (pos < size) {
        signal?.throwIfAborted()
        const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - pos), pos)
        check(bytesRead > 0, 'File changed during read', 'CONFLICT')
        processLineChunk(buffer, bytesRead, pos, state, onLine)
        pos += bytesRead
    }
    if (state.parts.length) {
        emitLine(state, Buffer.alloc(0), size, onLine)
    }
    return state.lineNumber
}
