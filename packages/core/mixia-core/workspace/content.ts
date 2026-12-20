import { z } from 'zod'
import {
    offsetSchema,
    textEditSchema,
    textReadFields,
    validate,
    viewDefaults,
    type ViewPolicy,
} from '../schema.js'
import type { Args } from '../contracts.js'
import * as fs from 'node:fs/promises'
import { check } from '../common.js'
import { countLines, fileView, isContinuation, sliceBuffer } from '../shared/slice.js'
import { inspect } from './paths.js'
import { atomic, contentRevision, scanFile } from './revisions.js'

type TextBounds = Pick<ViewPolicy, 'max_bytes' | 'max_lines'>

/** Identifies the workspace-relative target bound to a file-backed view page. */
export interface FileViewTarget {
    workspace_id: string
    path: string
}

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

/** Read the first bounded UTF-8 page. Continue with readChunk at the returned byte offset. */
export function readText(file: string, maxBytes: number = viewDefaults.max_bytes) {
    return readChunk(file, 0, { max_bytes: maxBytes, max_lines: viewDefaults.max_lines })
}

/**
 * Read at most one page, respecting both byte and line budgets, while preserving
 * the stat version observed on the open handle for file-backed view binding.
 */
async function readChunkVersioned(
    file: string,
    start: unknown = 0,
    policy: TextBounds & Partial<Pick<ViewPolicy, 'max_file_bytes'>> = viewDefaults,
    includeRevision?: boolean,
) {
    const stat = await inspect(file)
    check(stat && stat.isFile(), 'Expected file')
    const at = offset(start, stat.size)
    const limit = Math.min(policy.max_bytes, policy.max_file_bytes ?? policy.max_bytes)
    check(limit > 0, 'Expected a positive page size', 'LIMIT')
    const { data, revision, size, version } = await scanFile(file, at, limit, includeRevision)
    const slice = sliceBuffer(data, 0, limit, policy.max_lines, at + data.length < size)
    const next = at + slice.nextOffset
    check(next > at || next === size, 'Byte limit cannot fit one UTF-8 character', 'LIMIT')
    return {
        version,
        chunk: {
            content: slice.content,
            offset: at,
            next,
            truncated: next < size,
            ...(revision === undefined ? {} : { revision }),
            size,
        },
    }
}

/**
 * Read at most one page, respecting both byte and line budgets. A partial byte
 * read has a whole-file revision only when cached or explicitly requested. The next
 * byte offset always advances unless this call has reached the end of the file.
 */
export async function readChunk(
    file: string,
    start: unknown = 0,
    policy: TextBounds & Partial<Pick<ViewPolicy, 'max_file_bytes'>> = viewDefaults,
    includeRevision?: boolean,
) {
    return (await readChunkVersioned(file, start, policy, includeRevision)).chunk
}

/** Apply the same pagination, revision and full-file view binding to ordinary files and knowledge. */
export async function readPage(file: string, args: Args, policy: ViewPolicy, target: FileViewTarget) {
    const include = validate(textReadFields.include_revision, args.include_revision, 'include_revision')
    const { chunk, version } = await readChunkVersioned(file, args.offset, policy, include)
    return {
        ...chunk,
        [fileView]: {
            workspace_id: target.workspace_id,
            path: target.path,
            version,
            size: chunk.size,
        },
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
