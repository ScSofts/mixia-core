import { contains } from '../../ability/catalog.js'
import type { ViewRecord } from '../../schema/context.js'
import { indexLines } from '../../shared/slice.js'
import type { ViewJournal, ViewSpan } from './journal.js'

/** Lightweight per-call metadata retained in RAM even when full text is evicted to disk. */
interface IndexedView {
    call_id: string
    tool: string
    grants: readonly string[]
    bytes: number
    lines: number
    meta: Record<string, string | number | boolean>
    truncated: boolean
    created_at: number
    span?: ViewSpan
}

/** Hot in-memory payload cached up to maxStoreBytes with lazy line-offset indexing. */
interface CachedPayload {
    text: string
    buffer: Buffer
    lineOffsets?: number[]
}

/**
 * Resolved tool-result entry authorized for the calling task.
 * Provides direct access to the full UTF-8 text, raw buffer and lazy line offset index.
 */
export interface ViewEntry extends IndexedView {
    text: string
    buffer: Buffer
    /** Return the cached or lazily computed UTF-8 byte start offsets for each 1-based line. */
    offsets(): readonly number[]
}

/** Public summary returned by view-list without exposing raw tool payload text. */
export interface ViewSummary {
    call_id: string
    tool: string
    bytes: number
    lines: number
    truncated: boolean
    created_at: number
}

/** Build a lazy offset accessor bound to one cached payload object. */
function entryFrom(meta: IndexedView, payload: CachedPayload): ViewEntry {
    return {
        ...meta,
        text: payload.text,
        buffer: payload.buffer,
        /** Compute and memoize line byte offsets on the first seek or search call. */
        offsets() {
            payload.lineOffsets ??= indexLines(payload.buffer)
            return payload.lineOffsets
        },
    }
}

/**
 * Manage one task's private tool-result views with bounded RAM caching and optional disk persistence.
 * When persisted, evicted entries stay indexed and reload on demand without duplicating full text in RAM.
 */
export function createViewStore(maxStoreBytes: number, journal?: ViewJournal) {
    const index = new Map<string, IndexedView>()
    const cache = new Map<string, CachedPayload>()
    let cachedBytes = 0

    /** Remove the oldest cached payload and drop its index entry when no disk backing exists. */
    function evictOldest() {
        const oldest = cache.keys().next().value
        if (!oldest) {
            return false
        }
        const dropped = cache.get(oldest)
        cache.delete(oldest)
        cachedBytes -= dropped?.buffer.length ?? 0
        if (!journal) {
            index.delete(oldest)
        }
        return true
    }

    /** Insert or refresh a payload in the bounded RAM cache and evict older entries as needed. */
    function remember(callId: string, text: string): CachedPayload {
        const buffer = Buffer.from(text, 'utf8')
        const existing = cache.get(callId)
        if (existing) {
            cache.delete(callId)
            cachedBytes -= existing.buffer.length
        }
        const payload: CachedPayload = { text, buffer }
        if (buffer.length > maxStoreBytes) {
            return payload
        }
        while (cachedBytes + buffer.length > maxStoreBytes && evictOldest()) {
            // Continue evicting until the new payload fits within the RAM cache budget.
        }
        cache.set(callId, payload)
        cachedBytes += buffer.length
        return payload
    }

    /** Persist and index a tool result while keeping RAM usage within maxStoreBytes. */
    function put(record: ViewRecord) {
        const span = journal?.append(record)
        const meta: IndexedView = {
            call_id: record.call_id,
            tool: record.tool,
            grants: [...record.grants],
            bytes: record.bytes,
            lines: record.lines,
            meta: { ...record.meta },
            truncated: record.truncated,
            created_at: record.created_at,
            span,
        }
        if (!journal && record.bytes > maxStoreBytes) {
            return false
        }
        index.set(record.call_id, meta)
        remember(record.call_id, record.text)
        return true
    }

    /** Copy recovered records into this task's independent store and journal on session resume. */
    function seed(records: readonly ViewRecord[]) {
        records.forEach(put)
    }

    /** Resolve a call ID only if it exists in this task and all recorded grants are still held. */
    function get(callId: string, abilities: readonly string[]): ViewEntry | undefined {
        const meta = index.get(callId)
        if (!meta || !contains(abilities, meta.grants)) {
            return undefined
        }
        const cached = cache.get(callId)
        if (cached) {
            cache.delete(callId)
            cache.set(callId, cached)
            return entryFrom(meta, cached)
        }
        if (!journal || !meta.span) {
            return undefined
        }
        const reloaded = journal.read(meta.span)
        return entryFrom(meta, remember(callId, reloaded.text))
    }

    /** List stored call summaries visible under the caller's current grants, newest first. */
    function list(abilities: readonly string[], limit = 20): ViewSummary[] {
        return [...index.values()]
            .filter((entry) => contains(abilities, entry.grants))
            .reverse()
            .slice(0, limit)
            .map(({ call_id, tool, bytes, lines, truncated, created_at }) => ({
                call_id,
                tool,
                bytes,
                lines,
                truncated,
                created_at,
            }))
    }

    return { put, seed, get, list }
}

/** Owns one task's private tool-result index, bounded RAM cache and optional journal backing. */
export type ViewStore = ReturnType<typeof createViewStore>
