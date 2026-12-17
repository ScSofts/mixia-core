import { z } from 'zod'
import { offsetSchema, textEditSchema, validate } from '../schema.js'
import * as fs from 'node:fs'
import { check } from '../common.js'
import { inspect } from './paths.js'
import { atomic, contentRevision, scanFile } from './revisions.js'

/** Validate the shared 2048-byte and 200-line text limit before writing. */
export function bounded(value: unknown): string {
    const text = validate(z.string(), value, 'text')
    check(
        Buffer.byteLength(text) <= 2048 &&
            (text.match(/\r\n|\r|\n/g)?.length ?? 0) + (text && !/[\r\n]$/.test(text) ? 1 : 0) <= 200,
        'Maximum 2048 bytes or 200 lines',
        'LIMIT',
    )
    return text
}

/** Accept only safe integer byte positions inside the file. */
function offset(value: unknown, max: number) {
    return validate(offsetSchema.max(max), value, 'byte offset')
}

/** Detect a UTF-8 continuation byte to prevent partial character reads and writes. */
function continuation(byte?: number) {
    return byte !== undefined && (byte & 192) === 128
}

/** Find the last allowed line boundary, treating CRLF as one newline. */
function lineEnd(data: Buffer, end: number) {
    let lines = 0
    const last = data.subarray(0, end).findIndex((byte, index) => {
        const newline = byte === 10 || (byte === 13 && data[index + 1] !== 10)
        return newline && ++lines === 200
    })
    if (last >= 0) {
        return last + 1
    }
    return end
}
const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })

/** Return a bounded UTF-8 excerpt, its next byte offset and the complete file revision. */
export function readChunk(file: string, start: unknown = 0) {
    const stat = inspect(file)
    check(stat && stat.isFile(), 'Expected file')
    const at = offset(start, stat.size)
    const { data, revision, size } = scanFile(file, at, 2049)
    let end = Math.min(2048, data.length)
    while (end && continuation(data[end])) {
        end--
    }
    check(!continuation(data[0]), 'Offset inside a UTF-8 sequence')
    end = lineEnd(data, end)
    return {
        content: decoder.decode(data.subarray(0, end)),
        offset: at,
        next: at + end,
        truncated: at + end < size,
        revision,
    }
}

/** Apply a revision-checked replacement, append or byte-range edit atomically. */
export function edit(file: string, input: Record<string, unknown>) {
    const args = validate(textEditSchema, input, 'edit')
    const text = bounded(args.content)
    check(inspect(file)?.isFile(), 'Expected existing file')
    const data = fs.readFileSync(file)
    check(contentRevision(data) === args.revision, 'Stale file revision', 'CONFLICT')
    const mode = args.mode ?? 'replace'
    const start = mode === 'append' ? data.length : mode === 'range' ? offset(args.start, data.length) : 0
    const end = mode === 'range' ? offset(args.end, data.length) : data.length
    check(start <= end && !continuation(data[start]) && !continuation(data[end]), 'Invalid UTF-8 range')
    const output = Buffer.concat([data.subarray(0, start), Buffer.from(text), data.subarray(end)])
    atomic(file, output)
    return { revision: contentRevision(output) }
}
