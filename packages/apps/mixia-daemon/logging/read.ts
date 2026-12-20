import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
    LOG_CATEGORIES,
    LOG_LEVEL_RANK,
    LOG_LEVELS,
    type LogCategory,
    type LogLevel,
    type RuntimeLogEntry,
} from 'mixia-core'

/** Validates query parameters for daemon.log.read and the offline daemon logs CLI command. */
export const logQuerySchema = z.strictObject({
    category: z.enum(LOG_CATEGORIES).optional(),
    level: z.enum(LOG_LEVELS).optional(),
    tid: z.string().min(1).optional(),
    kernel_tid: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    since: z.int().nonnegative().optional(),
    limit: z.int().positive().max(500).optional(),
})

/** Validated log filter and pagination options. */
export type LogQuery = z.infer<typeof logQuerySchema>

/** Result payload returned by readLogEntries and daemon.log.read. */
export interface LogReadResult {
    entries: RuntimeLogEntry[]
    truncated: boolean
}

const DEFAULT_LOG_LIMIT = 100
const READ_CHUNK_BYTES = 64 * 1024
const MAX_LINE_CARRY_BYTES = 256 * 1024
const NEWLINE_BYTE = 0x0a

/** Resolve one active (index 0) or rotated (index >= 1) log file path inside a category directory. */
export function categoryLogFile(logsDir: string, category: LogCategory, index = 0): string {
    const dir = join(logsDir, category)
    return index === 0 ? join(dir, `${category}.log`) : join(dir, `${category}.log.${index}`)
}

/** Extract rotation index from a category log filename, returning -1 for unrelated files. */
function parseRotationIndex(category: LogCategory, filename: string): number {
    if (filename === `${category}.log`) {
        return 0
    }
    const prefix = `${category}.log.`
    if (!filename.startsWith(prefix)) {
        return -1
    }
    const raw = filename.slice(prefix.length)
    return /^\d+$/.test(raw) ? Number(raw) : -1
}

/** List all existing log files for one category ordered from active (newest) to oldest rotated file. */
async function listCategoryFilesNewestFirst(logsDir: string, category: LogCategory): Promise<string[]> {
    const dir = join(logsDir, category)
    let names: string[]
    try {
        names = await readdir(dir)
    } catch {
        return []
    }
    return names
        .map((name) => ({ name, index: parseRotationIndex(category, name) }))
        .filter((item) => item.index >= 0)
        .sort((a, b) => a.index - b.index)
        .map((item) => join(dir, item.name))
}

/** Safely parse one JSON Lines log entry, ignoring blank or truncated lines. */
function parseLine(line: string): RuntimeLogEntry | undefined {
    if (!line.trim()) {
        return undefined
    }
    try {
        const parsed = JSON.parse(line) as Partial<RuntimeLogEntry>
        const valid =
            parsed &&
            typeof parsed.time === 'number' &&
            typeof parsed.level === 'string' &&
            typeof parsed.category === 'string' &&
            typeof parsed.source === 'string' &&
            typeof parsed.message === 'string'
        return valid ? (parsed as RuntimeLogEntry) : undefined
    } catch {
        return undefined
    }
}

/** Determine whether one log entry satisfies every active filter criterion. */
function matchesFilter(entry: RuntimeLogEntry, query: LogQuery, minRank: number): boolean {
    if ((LOG_LEVEL_RANK[entry.level as LogLevel] ?? 0) < minRank) {
        return false
    }
    if (query.tid && entry.tid !== query.tid) {
        return false
    }
    if (query.kernel_tid && entry.kernel_tid !== query.kernel_tid) {
        return false
    }
    if (query.source && !entry.source.startsWith(query.source)) {
        return false
    }
    if (query.since !== undefined && entry.time < query.since) {
        return false
    }
    return true
}

/** Split a raw buffer on its first LF byte so UTF-8 characters across chunk boundaries stay intact. */
function splitChunkAtFirstNewline(chunk: Buffer): { remainder: Buffer; lines: string[] } {
    const firstNewline = chunk.indexOf(NEWLINE_BYTE)
    if (firstNewline === -1) {
        const bounded = chunk.length > MAX_LINE_CARRY_BYTES ? Buffer.alloc(0) : chunk
        return { remainder: bounded, lines: [] }
    }
    const remainder = chunk.subarray(0, firstNewline)
    const completeText = chunk.subarray(firstNewline + 1).toString('utf8')
    return { remainder, lines: completeText.split(/\r?\n/).reverse() }
}

/** Parse one log line when it passes the active filter criteria. */
function parseMatchingLine(line: string, query: LogQuery, minRank: number): RuntimeLogEntry | undefined {
    const entry = parseLine(line)
    if (!entry || !matchesFilter(entry, query, minRank)) {
        return undefined
    }
    return entry
}

/** Append matching parsed entries from newline-separated text lines up to the remaining capacity. */
function collectMatchingLines(
    lines: readonly string[],
    query: LogQuery,
    minRank: number,
    needed: number,
    out: RuntimeLogEntry[],
) {
    const remaining = needed - out.length
    if (remaining <= 0) {
        return
    }
    const matches = lines
        .map((line) => parseMatchingLine(line, query, minRank))
        .filter((entry): entry is RuntimeLogEntry => entry !== undefined)
    out.push(...matches.slice(0, remaining))
}

/** Read matching entries backward from the end of one log file in bounded chunks until needed are found. */
async function readFileNewestEntries(
    filePath: string,
    query: LogQuery,
    minRank: number,
    needed: number,
): Promise<RuntimeLogEntry[]> {
    if (needed <= 0) {
        return []
    }
    let handle
    try {
        handle = await open(filePath, 'r')
    } catch {
        return []
    }
    try {
        const { size } = await handle.stat()
        if (size === 0) {
            return []
        }
        return await scanHandleBackward(handle, size, query, minRank, needed)
    } catch {
        return []
    } finally {
        await handle.close()
    }
}

/** Scan an open file handle from EOF toward byte 0 in 64 KiB chunks until needed matches are gathered. */
async function scanHandleBackward(
    handle: Awaited<ReturnType<typeof open>>,
    size: number,
    query: LogQuery,
    minRank: number,
    needed: number,
): Promise<RuntimeLogEntry[]> {
    const collected: RuntimeLogEntry[] = []
    let offset = size
    let trailing: Buffer = Buffer.alloc(0)

    while (offset > 0 && collected.length < needed) {
        const length = Math.min(READ_CHUNK_BYTES, offset)
        offset -= length
        const chunk = Buffer.allocUnsafe(length)
        const { bytesRead } = await handle.read(chunk, 0, length, offset)
        const slice = chunk.subarray(0, bytesRead)
        const combined = trailing.length > 0 ? Buffer.concat([slice, trailing]) : slice
        const split = splitChunkAtFirstNewline(combined)
        trailing = split.remainder
        collectMatchingLines(split.lines, query, minRank, needed, collected)
    }

    if (offset === 0 && trailing.length > 0 && collected.length < needed) {
        collectMatchingLines([trailing.toString('utf8')], query, minRank, needed, collected)
    }
    return collected
}

/** Read up to limit + 1 newest matching entries for one category in chronological order. */
async function readCategoryEntries(
    logsDir: string,
    category: LogCategory,
    query: LogQuery,
    minRank: number,
    needed: number,
): Promise<RuntimeLogEntry[]> {
    const files = await listCategoryFilesNewestFirst(logsDir, category)
    const collected: RuntimeLogEntry[] = []
    let index = 0
    while (index < files.length && collected.length < needed) {
        const matches = await readFileNewestEntries(files[index]!, query, minRank, needed - collected.length)
        collected.push(...matches)
        index += 1
    }
    return collected.reverse()
}

/**
 * Read recent structured log entries from $DATA_DIR/logs across one or all categories.
 * Scans newest files backward in bounded chunks and returns the newest matches chronologically.
 */
export async function readLogEntries(logsDir: string, query: LogQuery = {}): Promise<LogReadResult> {
    const categories: readonly LogCategory[] = query.category ? [query.category] : LOG_CATEGORIES
    const minRank = query.level ? LOG_LEVEL_RANK[query.level] : 0
    const limit = query.limit ?? DEFAULT_LOG_LIMIT
    const needed = limit + 1
    const groups = await Promise.all(
        categories.map((category) => readCategoryEntries(logsDir, category, query, minRank, needed)),
    )
    const combined = groups.flat().sort((a, b) => a.time - b.time)
    const truncated = combined.length > limit
    return { entries: truncated ? combined.slice(-limit) : combined, truncated }
}
