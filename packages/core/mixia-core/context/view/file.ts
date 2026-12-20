import type { FileHandle } from 'node:fs/promises'
import { check } from '../../common.js'
import type { ViewPolicy } from '../../schema/context.js'
import { sliceBuffer } from '../../shared/slice.js'
import { windowAt, withVersionedFile } from '../../workspace/revisions.js'
import type { Storage } from '../../workspace/store.js'
import { clipLine, compileRegex, findLiteralInLine, findRegexInLine, type MatchItem } from './query.js'
import type { FileViewEntry } from './store.js'
import { seekLineOffset, streamLines } from './stream.js'

interface PendingContext {
    item: MatchItem
    remaining: number
}

/** Collect paginated matches and bounded surrounding context during a single streaming scan. */
function createMatchCollector(offset: number, limit: number, contextLines: number, policy: ViewPolicy) {
    let totalMatches = 0
    const recentBefore: string[] = []
    const candidates: MatchItem[] = []
    let pendingAfter: PendingContext[] = []

    /** Append the current line as trailing context to any recently captured matches. */
    function fillAfter(clipped: string) {
        if (!pendingAfter.length) {
            return
        }
        pendingAfter.forEach((pending) => {
            pending.item.after!.push(clipped)
            pending.remaining--
        })
        pendingAfter = pendingAfter.filter((pending) => pending.remaining > 0)
    }

    /** Record one match occurrence and retain it if it falls within the requested page window. */
    function accept(match: MatchItem) {
        const matchIndex = totalMatches++
        if (matchIndex < offset || candidates.length >= limit) {
            return
        }
        const item: MatchItem = contextLines ? { ...match, before: [...recentBefore], after: [] } : match
        candidates.push(item)
        if (contextLines) {
            pendingAfter.push({ item, remaining: contextLines })
        }
    }

    /** Update the sliding window of preceding context lines after scanning the current line. */
    function rememberBefore(clipped: string) {
        if (!contextLines) {
            return
        }
        recentBefore.push(clipped)
        if (recentBefore.length > contextLines) {
            recentBefore.shift()
        }
    }

    /** Process all matches found on one line and advance surrounding context buffers. */
    function onLine(line: string, matches: readonly MatchItem[]) {
        const clipped = contextLines ? clipLine(line, 1) : ''
        fillAfter(clipped)
        matches.forEach(accept)
        rememberBefore(clipped)
    }

    /** Cap collected matches to policy.max_bytes and return the paginated search response fields. */
    function finish(entry: FileViewEntry) {
        const page: MatchItem[] = []
        let usedBytes = 0
        let index = 0

        /** Append the next candidate unless doing so would exceed policy.max_bytes. */
        function take(at: number) {
            const candidate = candidates[at]!
            const itemBytes = Buffer.byteLength(JSON.stringify(candidate))
            if (page.length > 0 && usedBytes + itemBytes > policy.max_bytes) {
                return false
            }
            page.push(candidate)
            usedBytes += itemBytes
            return true
        }

        while (index < candidates.length && take(index)) {
            index++
        }
        const nextIndex = offset + page.length
        return {
            call_id: entry.call_id,
            tool: entry.tool,
            total_matches: totalMatches,
            matches: page,
            next_offset: nextIndex < totalMatches ? nextIndex : null,
            truncated: nextIndex < totalMatches,
        }
    }

    return { onLine, finish }
}

/** Resolve either a 1-based line seek or a validated 0-based byte offset for a file view. */
async function resolveFileStart(
    fd: FileHandle,
    size: number,
    args: { line?: number; offset?: number },
    signal?: AbortSignal,
) {
    if (args.line !== undefined) {
        return seekLineOffset(fd, size, args.line, signal)
    }
    const start = args.offset ?? 0
    check(start <= size, 'Invalid byte offset')
    return start
}

/** Compute line bounds when seeking by 1-based line and memoize total lines at EOF. */
function resolveByLine(
    entry: FileViewEntry,
    startLine: number,
    size: number,
    sliceLines: number,
    truncated: boolean,
) {
    const endLine = sliceLines ? startLine + sliceLines - 1 : startLine
    if (!truncated) {
        entry.setLines(size === 0 ? 0 : endLine)
    }
    return { startLine, endLine }
}

/** Derive line metadata for a file slice and memoize total lines when the read reaches EOF. */
function resolveLineNumbers(
    entry: FileViewEntry,
    args: { line?: number },
    startByte: number,
    size: number,
    sliceLines: number,
    truncated: boolean,
) {
    if (args.line !== undefined) {
        return resolveByLine(entry, args.line, size, sliceLines, truncated)
    }
    if (startByte !== 0) {
        return { startLine: null, endLine: null }
    }
    const endLine = sliceLines || 1
    if (!truncated) {
        entry.setLines(sliceLines)
    }
    return { startLine: 1, endLine }
}

/**
 * Perform a version-checked positional read on a file-backed view.
 * Byte offsets read directly without scanning prior bytes; line seeks stream fixed-size chunks
 * only up to the requested line, and all access fails with CONFLICT if the file changed.
 */
export function readFileView(
    storage: Pick<Storage, 'read'>,
    entry: FileViewEntry,
    args: { line?: number; offset?: number; max_lines?: number; max_bytes?: number },
    policy: ViewPolicy,
    signal?: AbortSignal,
) {
    const { workspace_id, path, version } = entry.source
    return storage.read(workspace_id, path, (file) =>
        withVersionedFile(file, version, async (fd, size) => {
            const maxBytes = Math.min(args.max_bytes ?? policy.max_bytes, policy.max_bytes)
            const maxLines = Math.min(args.max_lines ?? policy.max_lines, policy.max_lines)
            const startByte = await resolveFileStart(fd, size, args, signal)
            const readLength = Math.min(maxBytes + 1, size - startByte)
            const data = await windowAt(fd, startByte, readLength)
            const slice = sliceBuffer(data, 0, maxBytes, maxLines, startByte + data.length < size)
            check(
                slice.nextOffset > 0 || startByte === size,
                'Byte limit cannot fit one UTF-8 character',
                'LIMIT',
            )
            const nextOffset = startByte + slice.nextOffset
            const truncated = nextOffset < size
            const { startLine, endLine } = resolveLineNumbers(
                entry,
                args,
                startByte,
                size,
                slice.lines,
                truncated,
            )
            return {
                call_id: entry.call_id,
                tool: entry.tool,
                content: slice.content,
                start_line: startLine,
                end_line: endLine,
                total_lines: entry.lines,
                offset: startByte,
                next_offset: truncated ? nextOffset : null,
                truncated,
            }
        }),
    )
}

/** Stream a versioned file through a line matcher and return paginated matches. */
function scanMatches(
    storage: Pick<Storage, 'read'>,
    entry: FileViewEntry,
    matchLine: (line: string, lineNumber: number, startByte: number) => MatchItem[],
    args: { context_lines?: number; offset?: number; limit?: number },
    policy: ViewPolicy,
    signal?: AbortSignal,
) {
    const { workspace_id, path, version } = entry.source
    const collector = createMatchCollector(
        args.offset ?? 0,
        args.limit ?? 20,
        args.context_lines ?? 0,
        policy,
    )
    return storage.read(workspace_id, path, (file) =>
        withVersionedFile(file, version, async (fd, size) => {
            const totalLines = await streamLines(
                fd,
                size,
                (line, lineNumber, startByte) =>
                    collector.onLine(line, matchLine(line, lineNumber, startByte)),
                signal,
            )
            entry.setLines(totalLines)
            return collector.finish(entry)
        }),
    )
}

/** Stream literal substring search across the full versioned file backing a view. */
export function searchFileView(
    storage: Pick<Storage, 'read'>,
    entry: FileViewEntry,
    args: {
        query: string
        case_sensitive?: boolean
        context_lines?: number
        offset?: number
        limit?: number
    },
    policy: ViewPolicy,
    signal?: AbortSignal,
) {
    const caseSensitive = args.case_sensitive ?? false
    const needle = caseSensitive ? args.query : args.query.toLowerCase()
    return scanMatches(
        storage,
        entry,
        (line, lineNumber, startByte) =>
            findLiteralInLine(line, needle, caseSensitive, lineNumber, startByte),
        args,
        policy,
        signal,
    )
}

/** Stream line-scoped regex matching across the full versioned file backing a view. */
export function matchFileView(
    storage: Pick<Storage, 'read'>,
    entry: FileViewEntry,
    args: {
        pattern: string
        flags?: string
        context_lines?: number
        offset?: number
        limit?: number
    },
    policy: ViewPolicy,
    signal?: AbortSignal,
) {
    const regex = compileRegex(args.pattern, args.flags)
    return scanMatches(
        storage,
        entry,
        (line, lineNumber, startByte) => findRegexInLine(line, regex, lineNumber, startByte),
        args,
        policy,
        signal,
    )
}
