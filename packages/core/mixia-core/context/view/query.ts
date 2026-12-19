import { check, runtimeError } from '../../common.js'
import type { ViewPolicy } from '../../schema/context.js'
import { lineAtOffset, sliceBuffer } from '../../shared/slice.js'
import type { TextViewEntry } from './store.js'

/** Represents one matching occurrence inside a stored tool output. */
export interface MatchItem {
    line: number
    column: number
    offset: number
    text: string
    match?: string
    groups?: (string | null)[]
    before?: string[]
    after?: string[]
}

/** Extract a single 1-based line without trailing CR/LF characters using the byte offset index. */
function lineText(buffer: Buffer, offsets: readonly number[], lineNumber: number) {
    const start = offsets[lineNumber - 1]!
    const end = offsets[lineNumber]!
    return buffer
        .subarray(start, end)
        .toString('utf8')
        .replace(/\r?\n$|\r$/, '')
}

/** Collect up to contextLines lines immediately before or after the target 1-based line. */
function surrounding(buffer: Buffer, offsets: readonly number[], from: number, to: number) {
    const result: string[] = []
    for (let current = from; current <= to; current++) {
        result.push(clipLine(lineText(buffer, offsets, current), 1))
    }
    return result
}

/** Attach optional before/after context lines around a match when requested. */
function withContext(
    item: MatchItem,
    entry: TextViewEntry,
    offsets: readonly number[],
    contextLines: number,
): MatchItem {
    if (!contextLines) {
        return item
    }
    const before = surrounding(entry.buffer, offsets, Math.max(1, item.line - contextLines), item.line - 1)
    const after = surrounding(
        entry.buffer,
        offsets,
        item.line + 1,
        Math.min(entry.lines, item.line + contextLines),
    )
    return { ...item, before, after }
}

/** Clip a very long line around the match column so minified single-line files stay bounded. */
export function clipLine(line: string, column: number, maxChars = 512) {
    if (line.length <= maxChars) {
        return line
    }
    const start = Math.max(0, column - 1 - Math.floor(maxChars / 4))
    const end = Math.min(line.length, start + maxChars)
    const prefix = start > 0 ? '...' : ''
    const suffix = end < line.length ? '...' : ''
    return prefix + line.slice(start, end) + suffix
}

/** Find all literal substring occurrences inside one line and return their MatchItem records. */
export function findLiteralInLine(
    line: string,
    needle: string,
    caseSensitive: boolean,
    lineNumber: number,
    lineStartByte: number,
) {
    const haystack = caseSensitive ? line : line.toLowerCase()
    const matches: MatchItem[] = []
    let pos = haystack.indexOf(needle, 0)
    while (pos >= 0) {
        const offset = lineStartByte + Buffer.byteLength(line.slice(0, pos))
        matches.push({ line: lineNumber, column: pos + 1, offset, text: clipLine(line, pos + 1) })
        pos = haystack.indexOf(needle, pos + needle.length)
    }
    return matches
}

/** Advance regex lastIndex safely after a zero-length match so matching always terminates. */
function advanceZeroWidth(regex: RegExp, text: string, match: RegExpExecArray) {
    if (match[0].length) {
        return
    }
    regex.lastIndex = Math.min(text.length + 1, match.index + 1)
}

/** Evaluate a compiled global regex on one line and return its MatchItem records. */
export function findRegexInLine(line: string, regex: RegExp, lineNumber: number, lineStartByte: number) {
    const matches: MatchItem[] = []
    regex.lastIndex = 0
    let found = regex.exec(line)
    while (found) {
        const offset = lineStartByte + Buffer.byteLength(line.slice(0, found.index))
        const groups = found.slice(1).map((group) => group ?? null)
        matches.push({
            line: lineNumber,
            column: found.index + 1,
            offset,
            match: clipLine(found[0], 1, 256),
            groups: groups.map((g) => (g === null ? null : clipLine(g, 1, 256))),
            text: clipLine(line, found.index + 1),
        })
        advanceZeroWidth(regex, line, found)
        found = regex.exec(line)
    }
    return matches
}

/** Paginate matches while capping serialized payload size to policy.max_bytes. */
function paginateMatches(
    entry: TextViewEntry,
    offsets: readonly number[],
    all: MatchItem[],
    offset: number,
    limit: number,
    contextLines: number,
    policy: ViewPolicy,
) {
    const page: MatchItem[] = []
    let usedBytes = 0
    let index = offset
    const stop = Math.min(all.length, offset + limit)

    /** Append the next enriched match unless doing so would exceed policy.max_bytes. */
    function take(at: number) {
        const enriched = withContext(all[at]!, entry, offsets, contextLines)
        const itemBytes = Buffer.byteLength(JSON.stringify(enriched))
        if (page.length > 0 && usedBytes + itemBytes > policy.max_bytes) {
            return false
        }
        page.push(enriched)
        usedBytes += itemBytes
        return true
    }

    while (index < stop && take(index)) {
        index++
    }
    return {
        call_id: entry.call_id,
        tool: entry.tool,
        total_matches: all.length,
        matches: page,
        next_offset: index < all.length ? index : null,
        truncated: index < all.length,
    }
}

/** Compile a line-scoped global regex or raise an INVALID runtime error on bad syntax. */
export function compileRegex(pattern: string, flags = '') {
    try {
        return new RegExp(pattern, flags + 'g')
    } catch {
        throw runtimeError('INVALID', 'Invalid regex pattern')
    }
}

/**
 * Seek to a 1-based line or 0-based UTF-8 byte offset and return a bounded slice.
 * Requested limits are clamped to the configured view policy.
 */
export function readView(
    entry: TextViewEntry,
    args: { line?: number; offset?: number; max_lines?: number; max_bytes?: number },
    policy: ViewPolicy,
) {
    const offsets = entry.offsets()
    const totalLines = entry.lines
    const startByte = resolveStart(entry, offsets, args.line, args.offset)
    const maxBytes = Math.min(args.max_bytes ?? policy.max_bytes, policy.max_bytes)
    const maxLines = Math.min(args.max_lines ?? policy.max_lines, policy.max_lines)
    const slice = sliceBuffer(entry.buffer, startByte, maxBytes, maxLines)
    const startLine = totalLines ? lineAtOffset(offsets, slice.offset) : 1
    const endLine = slice.lines ? startLine + slice.lines - 1 : startLine
    return {
        call_id: entry.call_id,
        tool: entry.tool,
        content: slice.content,
        start_line: startLine,
        end_line: endLine,
        total_lines: totalLines,
        offset: slice.offset,
        next_offset: slice.truncated ? slice.nextOffset : null,
        truncated: slice.truncated,
    }
}

/** Resolve either a 1-based line seek or a 0-based byte offset into a validated byte offset. */
function resolveStart(entry: TextViewEntry, offsets: readonly number[], line?: number, offset?: number) {
    if (line === undefined) {
        return offset ?? 0
    }
    check(line <= Math.max(1, entry.lines), 'Line out of range')
    return offsets[line - 1] ?? entry.bytes
}

/** Perform paginated literal substring search across lines of a stored tool result. */
export function searchView(
    entry: TextViewEntry,
    args: {
        query: string
        case_sensitive?: boolean
        context_lines?: number
        offset?: number
        limit?: number
    },
    policy: ViewPolicy,
) {
    const offsets = entry.offsets()
    const caseSensitive = args.case_sensitive ?? false
    const needle = caseSensitive ? args.query : args.query.toLowerCase()
    const all: MatchItem[] = []
    for (let lineNumber = 1; lineNumber <= entry.lines; lineNumber++) {
        const text = lineText(entry.buffer, offsets, lineNumber)
        all.push(...findLiteralInLine(text, needle, caseSensitive, lineNumber, offsets[lineNumber - 1]!))
    }
    return paginateMatches(
        entry,
        offsets,
        all,
        args.offset ?? 0,
        args.limit ?? 20,
        args.context_lines ?? 0,
        policy,
    )
}

/** Perform paginated line-scoped regex matching across a stored tool result. */
export function matchView(
    entry: TextViewEntry,
    args: {
        pattern: string
        flags?: string
        context_lines?: number
        offset?: number
        limit?: number
    },
    policy: ViewPolicy,
) {
    const regex = compileRegex(args.pattern, args.flags)
    const offsets = entry.offsets()
    const all: MatchItem[] = []
    for (let lineNumber = 1; lineNumber <= entry.lines; lineNumber++) {
        const text = lineText(entry.buffer, offsets, lineNumber)
        all.push(...findRegexInLine(text, regex, lineNumber, offsets[lineNumber - 1]!))
    }
    return paginateMatches(
        entry,
        offsets,
        all,
        args.offset ?? 0,
        args.limit ?? 20,
        args.context_lines ?? 0,
        policy,
    )
}
