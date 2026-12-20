import { readdir, readFile } from 'node:fs/promises'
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

/** List all existing log files for one category ordered from oldest rotated file to active file. */
async function listCategoryFiles(logsDir: string, category: LogCategory): Promise<string[]> {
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
        .sort((a, b) => b.index - a.index)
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

/** Read and filter all matching log entries from a single rotated or active JSONL file. */
async function readFileEntries(
    filePath: string,
    query: LogQuery,
    minRank: number,
): Promise<RuntimeLogEntry[]> {
    let raw: string
    try {
        raw = await readFile(filePath, 'utf8')
    } catch {
        return []
    }
    return raw
        .split(/\r?\n/)
        .map(parseLine)
        .filter((entry): entry is RuntimeLogEntry => Boolean(entry) && matchesFilter(entry!, query, minRank))
}

/** Read and filter matching entries across all rotated and active files for one category. */
async function readCategoryEntries(
    logsDir: string,
    category: LogCategory,
    query: LogQuery,
    minRank: number,
): Promise<RuntimeLogEntry[]> {
    const files = await listCategoryFiles(logsDir, category)
    const chunks = await Promise.all(files.map((file) => readFileEntries(file, query, minRank)))
    return chunks.flat()
}

/**
 * Read recent structured log entries from $DATA_DIR/logs across one or all categories.
 * Returns the newest matching entries in chronological order, safely usable while offline.
 */
export async function readLogEntries(logsDir: string, query: LogQuery = {}): Promise<LogReadResult> {
    const categories: readonly LogCategory[] = query.category ? [query.category] : LOG_CATEGORIES
    const minRank = query.level ? LOG_LEVEL_RANK[query.level] : 0
    const limit = query.limit ?? DEFAULT_LOG_LIMIT
    const groups = await Promise.all(
        categories.map((category) => readCategoryEntries(logsDir, category, query, minRank)),
    )
    const combined = groups.flat().sort((a, b) => a.time - b.time)
    const truncated = combined.length > limit
    return { entries: truncated ? combined.slice(-limit) : combined, truncated }
}
