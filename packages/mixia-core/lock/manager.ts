import { notifyAll } from '../shared/values.js'
import { check, runtimeError } from '../common.js'
import type { Publish } from '../event/stream.js'

/**
 * Identifies a path reserved by a task in one workspace.
 * The lock covers overlapping parent and child paths. Acquisition time is in milliseconds.
 */
export interface FileLock {
    workspace_id: string
    path: string
    owner_tid: string
    acquired_at: number
}

/** Coordinate exclusive path writers and cancellable waiters within this runtime. */
export function createLocks(publish: Publish) {
    const locks = new Set<FileLock>()
    const waiters = new Set<() => void>()

    /** Normalize paths for platform-specific case comparison. */
    function canonical(path: string) {
        return process.platform === 'linux' ? path : path.normalize().toUpperCase()
    }

    /** Detect overlaps with another owner's reservation in the same workspace. */
    function conflict(workspace: string, path: string, owner: string) {
        const target = canonical(path)
        return [...locks].some((lock) => {
            const held = canonical(lock.path)
            return (
                lock.workspace_id === workspace &&
                lock.owner_tid !== owner &&
                (held === target || target.startsWith(held + '/') || held.startsWith(target + '/'))
            )
        })
    }

    /** Reject an operation that would violate an existing lock. */
    function writable(workspace: string, path: string, owner: string) {
        check(!conflict(workspace, path, owner), 'Locked path ' + path, 'LOCKED')
    }

    /** Wait for an exclusive lock or reject on cancellation or timeout. */
    function acquire(
        workspace_id: string,
        path: string,
        owner_tid: string,
        timeout: number,
        signal: AbortSignal,
    ) {
        return new Promise<FileLock>((resolve, reject) => {
            const timer = setTimeout(() => finish(runtimeError('TIMEOUT', 'Lock timed out')), timeout)

            /** Finish the pending acquisition with the caller's cancellation reason. */
            const abort = () => finish(signal.reason)

            /** Remove the timer and outstanding listeners before resolving or rejecting. */
            function finish(error?: unknown) {
                clearTimeout(timer)
                waiters.delete(attempt)
                signal.removeEventListener('abort', abort)
                if (error) {
                    reject(error)
                }
            }

            /** Claim a free path and return a copy of the new or existing lock. */
            function attempt() {
                if (signal.aborted) {
                    return abort()
                }
                if (conflict(workspace_id, path, owner_tid)) {
                    return
                }
                finish()
                const existing = [...locks].find((l) => l.workspace_id === workspace_id && l.path === path)
                const lock = existing ?? { workspace_id, path, owner_tid, acquired_at: Date.now() }
                locks.add(lock)
                if (!existing) {
                    publish({ type: 'lock_acquired', tid: owner_tid, workspace_id, path })
                }
                resolve({ ...lock })
            }
            waiters.add(attempt)
            signal.addEventListener('abort', abort, { once: true })
            attempt()
        })
    }

    /** Remove matching owned locks and wake waiters to retry acquisition. */
    function release(owner: string, workspace?: string, path?: string) {
        const owned = [...locks].filter(
            (lock) =>
                lock.owner_tid === owner &&
                (!workspace || (lock.workspace_id === workspace && lock.path === path)),
        )
        check(!workspace || owned.length, 'Lock not owned', 'DENIED')
        owned.forEach((lock) => {
            locks.delete(lock)
            publish({ type: 'lock_released', tid: owner, path: lock.path, workspace_id: lock.workspace_id })
        })
        notifyAll(waiters)
    }
    return {
        writable,
        acquire,
        release,
        /** Return detached reservations, optionally scoped to a workspace. */
        list: (workspace?: string) =>
            [...locks].filter((l) => !workspace || l.workspace_id === workspace).map((l) => ({ ...l })),
    }
}

/** Provides the lock table operations used by file tools and task cleanup. */
export type Locks = ReturnType<typeof createLocks>
