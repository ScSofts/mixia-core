import * as fs from 'node:fs'
import { viewRecordSchema, type ViewRecord } from '../../schema/context.js'
import { validate } from '../../schema/values.js'

/** Records the exact byte span of one serialized view line in a JSON Lines journal. */
export interface ViewSpan {
    offset: number
    length: number
}

/**
 * Provides append-only JSON Lines persistence with O(1) random-access reads by byte span.
 * Interrupted trailing writes without a newline are ignored on load and truncated on the next append.
 */
export interface ViewJournal {
    /** Append one validated view record and return its committed byte span. */
    append(record: ViewRecord): ViewSpan

    /** Read and validate a single persisted record at the recorded byte span. */
    read(span: ViewSpan): ViewRecord

    /** Load all committed records along with their byte spans for session recovery. */
    loadAll(): { record: ViewRecord; span: ViewSpan }[]
}

/** Collect every complete newline-terminated line span from a raw file buffer. */
function collectSpans(bytes: Buffer, end: number) {
    const spans: ViewSpan[] = []
    let start = 0
    while (start < end) {
        const nl = bytes.indexOf(10, start)
        const next = nl >= 0 ? nl + 1 : end
        spans.push({ offset: start, length: next - start })
        start = next
    }
    return spans
}

/** Decode and validate one newline-terminated JSON line from a buffer slice. */
function decodeLine(slice: Buffer) {
    return validate(viewRecordSchema, JSON.parse(slice.toString('utf8')), 'view record')
}

/** Create a random-access JSON Lines journal backed by a host-validated path resolver. */
export function createViewJournal(resolveFile: () => string): ViewJournal {
    let committed: number | undefined

    /** Read all committed lines and record any incomplete trailing byte boundary. */
    function loadAll() {
        const file = resolveFile()
        if (!fs.existsSync(file)) {
            return []
        }
        const bytes = fs.readFileSync(file)
        const end = bytes.lastIndexOf(10) + 1
        committed = end < bytes.length ? end : undefined
        return collectSpans(bytes, end).map((span) => ({
            span,
            record: decodeLine(bytes.subarray(span.offset, span.offset + span.length)),
        }))
    }

    /** Truncate any interrupted tail and append one validated record with private permissions. */
    function append(record: ViewRecord): ViewSpan {
        const file = resolveFile()
        const line = Buffer.from(
            JSON.stringify(validate(viewRecordSchema, record, 'view record')) + '\n',
            'utf8',
        )
        if (committed !== undefined) {
            fs.truncateSync(file, committed)
            committed = undefined
        }
        const offset = fs.existsSync(file) ? fs.statSync(file).size : 0
        fs.appendFileSync(file, line, { mode: 0o600 })
        return { offset, length: line.length }
    }

    /** Read only the requested byte span from disk so evicted records stay out of memory. */
    function read(span: ViewSpan): ViewRecord {
        const file = resolveFile()
        const fd = fs.openSync(file, 'r')
        const buf = Buffer.allocUnsafe(span.length)
        try {
            fs.readSync(fd, buf, 0, span.length, span.offset)
        } finally {
            fs.closeSync(fd)
        }
        return decodeLine(buf)
    }

    return { append, read, loadAll }
}
