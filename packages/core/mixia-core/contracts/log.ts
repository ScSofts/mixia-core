/** Authoritative log storage categories owned by the daemon process. */
export const LOG_CATEGORIES = ['daemon', 'kernels', 'workers'] as const

/** Authoritative severity levels ordered from most verbose to most critical. */
export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const

/** Identifies which category directory under $DATA_DIR/logs stores an entry. */
export type LogCategory = (typeof LOG_CATEGORIES)[number]

/** Identifies the operational severity of a structured log entry. */
export type LogLevel = (typeof LOG_LEVELS)[number]

/** Numeric rank for threshold filtering across severity levels. */
export const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
    debug: 10,
    info: 20,
    warn: 30,
    error: 40,
}

/**
 * Structured operational log entry emitted by daemon, core, kernel or worker processes.
 * Private task prompts, conversation messages, bearer tokens and provider API keys must
 * never be included; redaction helpers strip accidental secret patterns before storage.
 */
export interface RuntimeLogEntry {
    time: number
    level: LogLevel
    category: LogCategory
    source: string
    message: string
    pid?: number
    tid?: string
    kernel_tid?: string
    slot?: number
    workspace_id?: string
    code?: string
    data?: Record<string, unknown>
}

/** Optional host callback receiving operational log records from core and child processes. */
export type LogSink = (entry: RuntimeLogEntry) => void

const sensitiveKeyPattern = /^(api[_-]?key|token|authorization|password|secret|prompt|messages|cookie)$/i
const bearerPattern = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi
const secretTokenPattern = /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,})\b/g

/** Scrub bearer tokens, common API key prefixes and excessive length from log text. */
export function redactLogText(text: string, maxLength = 4096): string {
    const cleaned = text
        .replace(bearerPattern, 'Bearer [REDACTED]')
        .replace(secretTokenPattern, '[REDACTED]')
        .replace(/[\r\n]+/g, ' ')
        .trim()
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength) + '…' : cleaned
}

/** Recursively sanitize structured log metadata by redacting sensitive keys and strings. */
function sanitizeValue(value: unknown, depth: number): unknown {
    if (value === null || value === undefined) {
        return value
    }
    if (typeof value === 'string') {
        return redactLogText(value, 1024)
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return value
    }
    if (depth >= 3) {
        return '[TRUNCATED]'
    }
    if (Array.isArray(value)) {
        return value.slice(0, 32).map((item) => sanitizeValue(item, depth + 1))
    }
    if (typeof value === 'object') {
        return redactLogData(value as Record<string, unknown>, depth + 1)
    }
    return String(value)
}

/** Return a shallow-safe, redacted copy of structured operational log metadata. */
export function redactLogData(data: Record<string, unknown>, depth = 0): Record<string, unknown> {
    const output: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(data)) {
        output[key] = sensitiveKeyPattern.test(key) ? '[REDACTED]' : sanitizeValue(value, depth)
    }
    return output
}
