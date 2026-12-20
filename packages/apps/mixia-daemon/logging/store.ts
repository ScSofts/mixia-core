import { appendFile, mkdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
    LOG_CATEGORIES,
    LOG_LEVEL_RANK,
    redactLogData,
    redactLogText,
    type LogCategory,
    type LogLevel,
    type RuntimeLogEntry,
} from 'mixia-core'
import { createSerializer } from '../shared/serialize.js'
import { categoryLogFile, readLogEntries, type LogQuery, type LogReadResult } from './read.js'

/** Size-based rotation and severity threshold configuration for daemon-owned log files. */
export interface LogStoreConfig {
    level: LogLevel
    max_file_bytes: number
    max_files: number
}

/** Operational health counters reported by the daemon rotating log store. */
export interface LogStoreStats {
    failed_writes: number
    last_error: string | null
}

/** Centralized daemon logger storing daemon, kernel and worker logs under $DATA_DIR/logs/. */
export interface DaemonLogger {
    /** Persist one structured entry into its category log directory with automatic size rotation. */
    write(entry: RuntimeLogEntry): void
    /** Convenience helper to write a daemon-category log entry stamped with process.pid. */
    daemon(level: LogLevel, source: string, message: string, extra?: Partial<RuntimeLogEntry>): void
    /** Wait for all queued asynchronous log writes and rotations across every category to finish. */
    flush(): Promise<void>
    /** Read filtered recent entries from disk after flushing pending writes. */
    read(query?: LogQuery): Promise<LogReadResult>
    /** Report operational write-failure counters without throwing. */
    stats(): LogStoreStats
}

/** Delete a log file if present, ignoring ENOENT when older rotated generations do not exist. */
async function unlinkIfExists(filePath: string) {
    try {
        await unlink(filePath)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
        }
    }
}

/** Rename one rotated log generation when it exists, ignoring ENOENT for missing generations. */
async function renameIfExists(from: string, to: string) {
    try {
        await rename(from, to)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
        }
    }
}

/** Return the current byte size of a log file on disk, or zero when it does not yet exist. */
async function fileSize(filePath: string): Promise<number> {
    try {
        return (await stat(filePath)).size
    } catch {
        return 0
    }
}

/**
 * Rotate a category's log files so at most maxFiles versions exist (.log, .log.1, ...).
 * When creating a new active file would exceed maxFiles, the oldest file is deleted first.
 */
async function rotateCategory(logsDir: string, category: LogCategory, maxFiles: number) {
    if (maxFiles <= 1) {
        await unlinkIfExists(categoryLogFile(logsDir, category, 0))
        return
    }
    await unlinkIfExists(categoryLogFile(logsDir, category, maxFiles - 1))
    for (let index = maxFiles - 2; index >= 0; index--) {
        await renameIfExists(
            categoryLogFile(logsDir, category, index),
            categoryLogFile(logsDir, category, index + 1),
        )
    }
}

/** Sanitize and serialize one log record to a bounded single-line JSON Lines frame. */
function serializeEntry(entry: RuntimeLogEntry, maxBytes: number): string {
    const safe: RuntimeLogEntry = {
        time: entry.time,
        level: entry.level,
        category: entry.category,
        source: redactLogText(entry.source, 128),
        message: redactLogText(entry.message, Math.min(4096, Math.max(256, maxBytes - 256))),
        ...(entry.pid === undefined ? {} : { pid: entry.pid }),
        ...(entry.tid ? { tid: entry.tid } : {}),
        ...(entry.kernel_tid ? { kernel_tid: entry.kernel_tid } : {}),
        ...(entry.slot === undefined ? {} : { slot: entry.slot }),
        ...(entry.workspace_id ? { workspace_id: entry.workspace_id } : {}),
        ...(entry.code ? { code: entry.code } : {}),
        ...(entry.data ? { data: redactLogData(entry.data) } : {}),
    }
    return JSON.stringify(safe) + '\n'
}

/** Ensure the $DATA_DIR/logs root and its daemon, kernels and workers subdirectories exist. */
export async function ensureLogDirectories(logsDir: string) {
    await mkdir(logsDir, { recursive: true, mode: 0o700 })
    await Promise.all(
        LOG_CATEGORIES.map((category) => mkdir(join(logsDir, category), { recursive: true, mode: 0o700 })),
    )
}

const FAILURE_WARNING_INTERVAL_MS = 30_000

/** Check whether an unknown filesystem error represents a missing file or directory. */
function isNotFoundError(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

/**
 * Create the daemon's centralized rotating category logger.
 * Writes are serialized per category, secrets are redacted before disk I/O, and
 * each category rotates automatically at max_file_bytes keeping at most max_files versions.
 */
export function createLogStore(logsDir: string, config: LogStoreConfig): DaemonLogger {
    const minRank = LOG_LEVEL_RANK[config.level]
    const ready = new Set<LogCategory>()
    const queues = Object.fromEntries(
        LOG_CATEGORIES.map((category) => [category, createSerializer()]),
    ) as Record<LogCategory, ReturnType<typeof createSerializer>>
    let failedWrites = 0
    let lastError: string | null = null
    let lastWarnAt = 0

    /** Ensure a single category directory exists and mark it ready for direct appends. */
    async function ensureCategoryDir(category: LogCategory) {
        await mkdir(join(logsDir, category), { recursive: true, mode: 0o700 })
        ready.add(category)
    }

    /** Append a line to the active category file, rotating first when size cap is hit. */
    async function writeActiveFile(category: LogCategory, line: string) {
        const active = categoryLogFile(logsDir, category, 0)
        const incoming = Buffer.byteLength(line, 'utf8')
        const current = await fileSize(active)
        if (current > 0 && current + incoming > config.max_file_bytes) {
            await rotateCategory(logsDir, category, config.max_files)
        }
        await appendFile(active, line, { encoding: 'utf8', mode: 0o600 })
    }

    /** Append one serialized log line to its category file, recreating deleted directories once. */
    async function appendCategory(category: LogCategory, line: string) {
        if (!ready.has(category)) {
            await ensureCategoryDir(category)
        }
        try {
            await writeActiveFile(category, line)
        } catch (error) {
            ready.delete(category)
            if (!isNotFoundError(error)) {
                throw error
            }
            await ensureCategoryDir(category)
            await writeActiveFile(category, line)
        }
    }

    /** Track failed operational log writes and emit a rate-limited stderr diagnostic. */
    function recordWriteFailure(category: LogCategory, error: unknown) {
        failedWrites += 1
        const message = error instanceof Error ? error.message : String(error)
        lastError = redactLogText(message, 256)
        const now = Date.now()
        if (now - lastWarnAt < FAILURE_WARNING_INTERVAL_MS) {
            return
        }
        lastWarnAt = now
        console.error(
            `mixia-daemon: operational log write failed for "${category}" (${failedWrites} failed): ${lastError}`,
        )
    }

    /** Enqueue one structured log entry if it meets the configured severity threshold. */
    function write(entry: RuntimeLogEntry) {
        if (LOG_LEVEL_RANK[entry.level] < minRank) {
            return
        }
        const line = serializeEntry(entry, config.max_file_bytes)
        void queues[entry.category](() => appendCategory(entry.category, line)).catch((error) =>
            recordWriteFailure(entry.category, error),
        )
    }

    /** Convenience helper for daemon-owned lifecycle, gateway and supervisor log records. */
    function daemon(level: LogLevel, source: string, message: string, extra: Partial<RuntimeLogEntry> = {}) {
        write({
            time: Date.now(),
            level,
            category: 'daemon',
            source,
            message,
            pid: process.pid,
            ...extra,
        })
    }

    /** Drain all pending writes and rotations across daemon, kernels and workers categories. */
    async function flush() {
        await Promise.all(LOG_CATEGORIES.map((category) => queues[category](async () => undefined)))
    }

    /** Flush pending writes before querying rotated and active log files on disk. */
    async function read(query: LogQuery = {}) {
        await flush()
        return readLogEntries(logsDir, query)
    }

    /** Return current write-failure telemetry for daemon.status and diagnostics. */
    function stats(): LogStoreStats {
        return { failed_writes: failedWrites, last_error: lastError }
    }

    return { write, daemon, flush, read, stats }
}
