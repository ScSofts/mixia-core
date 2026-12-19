import type { ViewFileSource, ViewPolicy } from '../../schema/context.js'
import { countLines, fileView, sliceBuffer } from '../../shared/slice.js'
import type { ViewStore } from './store.js'

/** Check whether a value is a non-null plain object rather than an array or primitive. */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Check whether a sibling field is a compact scalar safe to preserve beside a preview. */
function isCompactScalar(value: unknown): value is string | number | boolean {
    if (typeof value === 'number' || typeof value === 'boolean') {
        return true
    }
    return typeof value === 'string' && Buffer.byteLength(value) <= 256
}

/** Collect compact scalar metadata fields (such as revision or size) from a content object. */
function collectMeta(raw: Record<string, unknown>) {
    const entries = Object.entries(raw).filter(([key, value]) => key !== 'content' && isCompactScalar(value))
    return Object.fromEntries(entries) as Record<string, string | number | boolean>
}

/** Extract inspectable UTF-8 text and compact metadata from any tool return value. */
function extractPayload(raw: unknown) {
    if (typeof raw === 'string') {
        return { text: raw, meta: {} as Record<string, string | number | boolean> }
    }
    if (isRecord(raw) && typeof raw.content === 'string') {
        return { text: raw.content, meta: collectMeta(raw) }
    }
    return {
        text: JSON.stringify(raw, null, 2) ?? 'null',
        meta: {} as Record<string, string | number | boolean>,
    }
}

/** Extract attached file-backed view metadata from a bounded file page if present. */
function extractFileSource(raw: unknown): ViewFileSource | undefined {
    if (!isRecord(raw) || !(fileView in raw)) {
        return undefined
    }
    return raw[fileView] as ViewFileSource
}

/** Store a lightweight file-backed view reference and return the bounded initial page. */
function limitFilePage(
    store: ViewStore,
    callId: string,
    tool: string,
    grants: readonly string[],
    source: ViewFileSource,
    text: string,
    meta: Record<string, string | number | boolean>,
) {
    const truncated = meta.truncated === true
    const fullInPage = meta.offset === 0 && !truncated
    const stored = store.put({
        call_id: callId,
        tool,
        grants: [...grants],
        text: '',
        bytes: source.size,
        lines: fullInPage ? countLines(text) : null,
        meta,
        truncated,
        created_at: Date.now(),
        source,
    })
    return {
        ...meta,
        call_id: callId,
        stored,
        content: text,
        ...(truncated
            ? { hint: 'Use view-read, view-search, or view-match with call_id to inspect the full file.' }
            : {}),
    }
}

/**
 * Store a tool result under its unique call_id and cap what enters model context.
 * File pages bind their call_id to the entire versioned file while returning only the initial page.
 * Other outputs within max_bytes and max_lines pass through unmodified; oversized outputs
 * return a bounded UTF-8 preview with call_id and preserved scalar metadata.
 */
export function limitToolResult(
    store: ViewStore,
    callId: string,
    tool: string,
    grants: readonly string[],
    raw: unknown,
    policy: ViewPolicy,
) {
    const { text, meta } = extractPayload(raw)
    const source = extractFileSource(raw)
    if (source) {
        return limitFilePage(store, callId, tool, grants, source, text, meta)
    }
    const buffer = Buffer.from(text, 'utf8')
    const bytes = buffer.length
    const lines = countLines(text)
    const oversized = bytes > policy.max_bytes || lines > policy.max_lines
    const truncated = oversized || Buffer.byteLength(JSON.stringify(raw) ?? 'null') > policy.max_bytes
    const stored = store.put({
        call_id: callId,
        tool,
        grants: [...grants],
        text,
        bytes,
        lines,
        meta,
        truncated,
        created_at: Date.now(),
    })
    if (!truncated) {
        return raw
    }
    const preview = sliceBuffer(buffer, 0, policy.max_bytes, policy.max_lines)
    return {
        ...meta,
        call_id: callId,
        truncated: true,
        stored,
        content: preview.content,
        total_bytes: bytes,
        total_lines: lines,
        shown_bytes: preview.nextOffset,
        shown_lines: preview.lines,
        hint: 'Use view-read, view-search, or view-match with call_id to inspect the full output.',
    }
}
