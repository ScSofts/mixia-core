import type { BigIntStats } from 'node:fs'
import { resolve, sep } from 'node:path'
import { check } from '../common.js'

/**
 * Identity of one open file version. Keep nanosecond timestamps and device and
 * inode numbers at full precision. This is a read optimization only. Writes
 * and integrity checks still compare SHA-256 against the actual file bytes.
 */
export function versionOf(stat: BigIntStats) {
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

/** A pending or completed digest. The cache never owns file handles or file contents. */
type Entry = { version: string; digest: Promise<string>; ready?: string }

/**
 * Bound retained revisions by entry count, evicting the least recently used path.
 * Callers must authorize and open the file before requesting its digest.
 * Concurrent misses on one version share a scan. A failed scan is retryable.
 */
export function createRevisionCache(limit: number) {
    check(Number.isSafeInteger(limit) && limit > 0, 'Expected a positive cache capacity')
    const entries = new Map<string, Entry>()

    /** Promote matching entries and discard obsolete file versions. */
    function lookup(file: string, version: string) {
        const key = resolve(file)
        const previous = entries.get(key)
        entries.delete(key)
        if (previous?.version === version) {
            entries.set(key, previous)
            return previous
        }
    }

    /** Reuse a matching digest or start one scan without caching any failure. */
    function get(file: string, version: string, compute: () => Promise<string>) {
        const previous = lookup(file, version)
        if (previous) {
            return previous.digest
        }
        const key = resolve(file)
        const entry: Entry = { version, digest: compute() }
        entries.set(key, entry)
        void entry.digest.then(
            (result) => {
                entry.ready = result
            },
            () => {
                if (entries.get(key) === entry) {
                    entries.delete(key)
                }
            },
        )
        if (entries.size > limit) {
            entries.delete(entries.keys().next().value!)
        }
        return entry.digest
    }

    /** Forget a replaced path, optionally including descendants of a moved or swapped tree. */
    function invalidate(file: string, tree = false) {
        const key = resolve(file)
        entries.delete(key)
        if (!tree) {
            return
        }
        const prefix = key + sep
        entries.forEach((_, path) => {
            if (path.startsWith(prefix)) {
                entries.delete(path)
            }
        })
    }

    return {
        get,
        invalidate,
        /** Return a known hash without starting or awaiting a scan for a partial read. */
        peek: (file: string, version: string) => lookup(file, version)?.ready,
    }
}

/** Share only metadata and digests across authorized chunk reads and stat calls in this process. */
export const revisions = createRevisionCache(512)

/** Drop affected paths even when a recursive operation only partially completes. */
export async function changing<T>(targets: string[], run: () => T) {
    try {
        return await run()
    } finally {
        targets.forEach((target) => revisions.invalidate(target, true))
    }
}
