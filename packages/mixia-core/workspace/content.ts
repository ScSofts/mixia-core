import { z } from 'zod'
import { offsetSchema, textEditSchema, validate, viewDefaults, type ViewPolicy } from '../schema.js'
import * as fs from 'node:fs/promises'
import { check } from '../common.js'
import { countLines, decodeUtf8, isContinuation, sliceBuffer } from '../shared/slice.js'
import { inspect } from './paths.js'
import { atomic, contentRevision, scanFile } from './revisions.js'

type TextBounds = Pick<ViewPolicy, 'max_bytes' | 'max_lines'>

/** Validate the configured byte and line text limit before writing. */
export function bounded(value: unknown, policy: TextBounds = viewDefaults): string {
    const text = validate(z.string(), value, 'text')
    check(
        Buffer.byteLength(text) <= policy.max_bytes && countLines(text) <= policy.max_lines,
        `Maximum ${policy.max_bytes} bytes or ${policy.max_lines} lines`,
        'LIMIT',
    )
    return text
}

/** Accept only safe integer byte positions inside the file. */
function offset(value: unknown, max: number) {
    return validate(offsetSchema.max(max), value, 'byte offset')
}

/** Read a complete UTF-8 file up to maxBytes along with its SHA-256 revision and byte size. */
export async function readText(file: string, maxBytes: number = viewDefaults.max_file_bytes) {
    const stat = await inspect(file)
    check(stat && stat.isFile(), 'Expected file')
    check(
        stat.size <= maxBytes,
        `File exceeds ${maxBytes} bytes; pass offset for chunked reads or use share.copy`,
        'LIMIT',
    )
    const data = await fs.readFile(file)
    return {
        content: decodeUtf8(data),
        revision: contentRevision(data),
        size: data.length,
    }
}

/** Return a bounded UTF-8 excerpt, its next byte offset and the complete file revision. */
export async function readChunk(file: string, start: unknown = 0, policy: TextBounds = viewDefaults) {
    const stat = await inspect(file)
    check(stat && stat.isFile(), 'Expected file')
    const at = offset(start, stat.size)
    const { data, revision, size } = await scanFile(file, at, policy.max_bytes + 4)
    const slice = sliceBuffer(data, 0, policy.max_bytes, policy.max_lines)
    return {
        content: slice.content,
        offset: at,
        next: at + slice.nextOffset,
        truncated: at + slice.nextOffset < size,
        revision,
    }
}

/** Apply a revision-checked replacement, append or byte-range edit atomically. */
export async function edit(
    file: string,
    input: Record<string, unknown>,
    policy: TextBounds = viewDefaults,
    signal?: AbortSignal,
) {
    const args = validate(textEditSchema, input, 'edit')
    const text = bounded(args.content, policy)
    check((await inspect(file))?.isFile(), 'Expected existing file')
    const data = await fs.readFile(file)
    check(contentRevision(data) === args.revision, 'Stale file revision', 'CONFLICT')
    const mode = args.mode ?? 'replace'
    const start = mode === 'append' ? data.length : mode === 'range' ? offset(args.start, data.length) : 0
    const end = mode === 'range' ? offset(args.end, data.length) : data.length
    check(start <= end && !isContinuation(data[start]) && !isContinuation(data[end]), 'Invalid UTF-8 range')
    const output = Buffer.concat([data.subarray(0, start), Buffer.from(text), data.subarray(end)])
    await atomic(file, output, signal)
    return { revision: contentRevision(output) }
}
