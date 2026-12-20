import { appendFileSync, existsSync, readFileSync, truncateSync, unlinkSync } from 'node:fs'
import type { Journal } from '../contracts.js'

/**
 * Open a single-writer journal with host-authorized path resolution.
 * A newline commits a record. An interrupted tail is ignored on load and
 * discarded on the next append so it cannot corrupt a valid record.
 */
export function jsonLines(resolveFile: () => string): Journal {
    let committed: number | undefined

    /** Decode complete lines and remember the byte boundary of an incomplete tail. */
    function load() {
        const file = resolveFile()
        if (!existsSync(file)) {
            return []
        }
        const bytes = readFileSync(file)
        const end = bytes.lastIndexOf(10) + 1
        committed = end < bytes.length ? end : undefined
        const lines = bytes.subarray(0, end).toString('utf8').split('\n')
        return lines.slice(0, -1).map((line) => JSON.parse(line) as unknown)
    }

    /** Finish recovery if necessary and append one newline-terminated record. */
    function append(record: unknown) {
        const file = resolveFile()
        const line = JSON.stringify(record)
        if (committed !== undefined) {
            truncateSync(file, committed)
            committed = undefined
        }
        appendFileSync(file, line + '\n', { mode: 0o600 })
    }

    /** Discard the journal and any pending recovery boundary. */
    function remove() {
        committed = undefined
        const file = resolveFile()
        if (existsSync(file)) {
            unlinkSync(file)
        }
    }
    return { load, append, remove }
}
