import { createActivity } from './activity.js'
import { createDependencies } from '../scheduler/dependencies.js'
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
export function createLocks(publish: Publish, dependencies = createDependencies()) {
    const activity = createActivity()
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

    /** Exclude other owners and prevent concurrent calls sharing one owner from racing. */
    function conflicts(workspace: string, path: string, owner: string, starting = false) {
        const target = canonical(path)
        return [...locks.keys()].filter((lock) => {
            const held = canonical(lock.path)
            return (
                lock.workspace_id === workspace &&
                (lock.owner_tid !== owner || (starting && locks.get(lock) === 'operation')) &&
                (covers(held, target) || covers(target, held))
            )
        })
    }

    /** Preserve the conflict code for other writers while rejecting unreserved targets separately. */
    function available(workspace: string, path: string, owner: string, starting = false) {
        relativePath(path)
        check(!conflicts(workspace, path, owner, starting).length, 'Locked path ' + path, 'LOCKED')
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
    async function reserve<T>(owner: string, scopes: readonly WriteScope[], run: () => T) {
        const acquired_at = Date.now()
        const pending = scopes.map(({ workspace_id, path }) => {
            available(workspace_id, path, owner, true)
            return { workspace_id, path, owner_tid: owner, acquired_at }
        })
        pending.forEach((lock) => locks.set(lock, 'operation'))
        try {
            return await run()
        } finally {
            pending.forEach((lock) => locks.delete(lock))
            notifyAll(waiters)
        }
    }

    /** Share workspace access with independent operations until each write has settled. */
    function withWrites<T>(owner: string, scopes: readonly WriteScope[], run: () => T) {
        return activity(
            scopes.map((scope) => scope.workspace_id),
            false,
            () => reserve(owner, scopes, run),
        )
    }

    /** Keep both trees stable while a snapshot is computed and its write set is committed. */
    function snapshot<T>(ids: string[], run: (write: typeof reserve) => T) {
        return activity(ids, true, () => run(reserve))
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
            let clearWait: (() => void) | undefined
            const timer = setTimeout(() => finish(runtimeError('TIMEOUT', 'Lock timed out')), timeout)

            /** Finish the pending acquisition with the caller's cancellation reason. */
            const abort = () => finish(signal.reason || runtimeError('CANCELLED', 'Lock request cancelled'))

            /** Remove the timer and outstanding listeners before resolving or rejecting. */
            function finish(error?: unknown) {
                clearWait?.()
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
                const owners = conflicts(workspace_id, path, owner_tid, false).map((lock) => lock.owner_tid)
                if (owners.length) {
                    return block(owners)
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
            /** Refresh dependencies as individual conflicting owners release their locks. */
            function block(owners: string[]) {
                clearWait?.()
                try {
                    clearWait = dependencies.wait(owner_tid, owners, 'all')
                } catch (error) {
                    finish(error)
                }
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
        dependencies,
        writable,
        withWrites,
        snapshot,
        /** Keep a read of the current tree independent of file write locks. */
        reading: <T>(id: string, run: () => T) => activity([id], false, run),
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
