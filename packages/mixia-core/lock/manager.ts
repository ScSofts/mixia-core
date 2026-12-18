import { notifyAll } from '../shared/values.js'
import { check, runtimeError } from '../common.js'
import type { Publish } from '../event/stream.js'
import { relativePath } from '../workspace/paths.js'

/**
 * One write target in an authorized workspace, including its descendants.
 * Paths are portable, slash-separated and relative to the workspace root.
 * The caller must independently validate authority, links and protected files.
 */
export interface WriteScope {
    workspace_id: string
    path: string
}

/**
 * Identifies a path reserved by a task in one workspace.
 * The lock covers overlapping parent and child paths. Acquisition time is in milliseconds.
 */
export interface FileLock extends WriteScope {
    owner_tid: string
    acquired_at: number
}

/** Coordinate exclusive path writers and cancellable waiters within this runtime. */
export function createLocks(publish: Publish) {
    const locks = new Map<FileLock, 'task' | 'operation'>()
    const waiters = new Set<() => void>()

    /** Normalize paths for platform-specific case comparison. */
    function canonical(path: string) {
        return process.platform === 'linux' ? path : path.normalize().toUpperCase()
    }

    /** Compare complete path components so siblings with common prefixes remain independent. */
    function covers(parent: string, child: string) {
        return child === parent || child.startsWith(parent + '/')
    }

    /** Match an explicit reservation for idempotent acquisition and targeted unlock. */
    function taskLock(lock: FileLock, workspace: string, path: string) {
        return (
            locks.get(lock) === 'task' &&
            lock.workspace_id === workspace &&
            canonical(lock.path) === canonical(path)
        )
    }

    /** Detect overlaps with another owner's reservation in the same workspace. */
    function conflict(workspace: string, path: string, owner: string) {
        const target = canonical(path)
        return [...locks.keys()].some((lock) => {
            const held = canonical(lock.path)
            return (
                lock.workspace_id === workspace &&
                lock.owner_tid !== owner &&
                (covers(held, target) || covers(target, held))
            )
        })
    }

    /** Preserve the conflict code for other writers while rejecting unreserved targets separately. */
    function available(workspace: string, path: string, owner: string) {
        relativePath(path)
        check(!conflict(workspace, path, owner), 'Locked path ' + path, 'LOCKED')
    }

    /** Require an owned reservation on the target or an ancestor, never just a child. */
    function writable(workspace: string, path: string, owner: string) {
        available(workspace, path, owner)
        const target = canonical(path)
        const owned = [...locks.keys()].some(
            (lock) =>
                lock.workspace_id === workspace &&
                lock.owner_tid === owner &&
                covers(canonical(lock.path), target),
        )
        check(owned, 'Write lock required for ' + path, 'DENIED')
    }

    /**
     * Reserve every target before invoking a mutation, or throw LOCKED without
     * acquiring any. Operation records have their own identity so releasing them
     * cannot discard an overlapping task lock. Only explicit locks emit path events.
     * A returned promise must settle only after all writes have stopped.
     */
    function withWrites<T>(owner: string, scopes: readonly WriteScope[], run: () => T): T
    /** Hold the reservations through synchronous failure or asynchronous cleanup. */
    function withWrites(owner: string, scopes: readonly WriteScope[], run: () => unknown) {
        const acquired_at = Date.now()
        const pending = scopes.map(({ workspace_id, path }) => {
            available(workspace_id, path, owner)
            return { workspace_id, path, owner_tid: owner, acquired_at }
        })
        pending.forEach((lock) => locks.set(lock, 'operation'))

        /** Drop only this call's records before waking conflicting waiters. */
        function finish() {
            pending.forEach((lock) => locks.delete(lock))
            notifyAll(waiters)
        }

        let result: unknown
        try {
            result = run()
        } catch (error) {
            finish()
            throw error
        }
        if (result instanceof Promise) {
            return result.finally(finish)
        }
        finish()
        return result
    }

    /** Wait for an exclusive lock or reject on cancellation or timeout. */
    function acquire(
        workspace_id: string,
        path: string,
        owner_tid: string,
        timeout: number,
        signal: AbortSignal,
    ) {
        relativePath(path)
        return new Promise<FileLock>((resolve, reject) => {
            const timer = setTimeout(() => finish(runtimeError('TIMEOUT', 'Lock timed out')), timeout)

            /** Finish the pending acquisition with the caller's cancellation reason. */
            const abort = () => finish(signal.reason || runtimeError('CANCELLED', 'Lock request cancelled'))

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
                const existing = [...locks.keys()].find((lock) => taskLock(lock, workspace_id, path))
                const lock = existing ?? { workspace_id, path, owner_tid, acquired_at: Date.now() }
                locks.set(lock, 'task')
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
        const owned = [...locks.keys()].filter(
            (lock) =>
                locks.get(lock) === 'task' &&
                lock.owner_tid === owner &&
                (workspace === undefined || (path !== undefined && taskLock(lock, workspace, path))),
        )
        check(workspace === undefined || owned.length, 'Lock not owned', 'DENIED')
        owned.forEach((lock) => {
            locks.delete(lock)
            publish({ type: 'lock_released', tid: owner, path: lock.path, workspace_id: lock.workspace_id })
        })
        notifyAll(waiters)
    }
    return {
        writable,
        withWrites,
        acquire,
        release,
        /** Return detached reservations, optionally scoped to a workspace. */
        list: (workspace?: string) =>
            [...locks.keys()]
                .filter((l) => !workspace || l.workspace_id === workspace)
                .map((l) => ({ ...l })),
    }
}

/** Provides the lock table operations used by file tools and task cleanup. */
export type Locks = ReturnType<typeof createLocks>
