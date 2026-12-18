import { check } from '../common.js'

/**
 * Protect tree snapshots and directory swaps across awaits. Positive counts
 * represent concurrent file operations. An exclusive snapshot owns all its
 * workspaces together until it finishes, including rollback and cleanup.
 */
export function createActivity() {
    const active = new Map<string, number>()

    /** Refuse conflicting work before claiming any workspace, without queuing stale calls. */
    return async function activity<T>(ids: readonly string[], exclusive: boolean, run: () => T) {
        const unique = [...new Set(ids)]
        const free = unique.every((id) => (exclusive ? !active.has(id) : active.get(id) !== -1))
        check(free, 'Workspace busy', 'LOCKED')
        unique.forEach((id) => active.set(id, exclusive ? -1 : (active.get(id) ?? 0) + 1))
        try {
            return await run()
        } finally {
            unique.forEach((id) => {
                const remaining = active.get(id)! - 1
                if (remaining > 0) {
                    active.set(id, remaining)
                    return
                }
                active.delete(id)
            })
        }
    }
}
