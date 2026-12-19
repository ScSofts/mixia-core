import { runtimeError } from '../common.js'

/**
 * A blocked task needs all dependencies to finish, or any one alternative.
 * Edges exist only for actual waits. A task without edges can make progress.
 */
interface Wait {
    ids: readonly string[]
    mode: 'all' | 'any'
    interruptible: boolean
}

/** Track child joins and conflicting lock owners in a single runtime-local graph. */
export function createDependencies() {
    const blocked = new Map<string, Wait>()

    /** Remove runnable tasks until only mutually blocked groups remain. */
    function stuck(owner: string) {
        const remaining = new Set(blocked.keys())
        /** Determine whether there is a way out of this set for one wait. */
        function canRun(id: string) {
            const { ids, mode } = blocked.get(id)!
            return mode === 'all'
                ? ids.every((target) => !remaining.has(target))
                : ids.some((target) => !remaining.has(target))
        }
        let size: number
        do {
            size = remaining.size
            remaining.forEach((id) => canRun(id) && remaining.delete(id))
        } while (size !== remaining.size && remaining.has(owner))
        return remaining.has(owner)
    }

    /** Replace one task's pending edges atomically or reject the cycle-closing operation. */
    function wait(owner: string, ids: readonly string[], mode: Wait['mode'], interruptible = false) {
        if (!ids.length) {
            /** Empty waits install no edges and leave existing registrations untouched. */
            return () => undefined
        }
        const previous = blocked.get(owner)
        const entry = { ids: [...new Set(ids)], mode, interruptible }
        blocked.set(owner, entry)
        if (stuck(owner)) {
            blocked.delete(owner)
            restore(owner, previous)
            throw runtimeError('DEADLOCK', 'Circular wait for a task or write lock')
        }
        /** Clear this wait only while its generation is still active. */
        return () => {
            if (blocked.get(owner) === entry) {
                blocked.delete(owner)
            }
        }
    }
    /** Restore a previously registered wait after rejecting a replacement. */
    function restore(owner: string, previous?: Wait) {
        if (previous) {
            blocked.set(owner, previous)
        }
    }

    /** Permission mail wakes child joins immediately, before the new approval edge is checked. */
    function approval(requester: string, approver: string) {
        const previous = blocked.get(approver)
        if (previous?.interruptible) {
            blocked.delete(approver)
        }
        try {
            return wait(requester, [approver], 'all')
        } catch (error) {
            restore(approver, previous)
            throw error
        }
    }
    return { wait, approval }
}

/** Shared dependency tracker for one task registry and its lock table. */
export type Dependencies = ReturnType<typeof createDependencies>
