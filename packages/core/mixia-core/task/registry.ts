import { initialize } from './initialize.js'
import type { createArchive } from '../runtime/archive.js'
import type { MessageList } from '../contracts.js'
import type { Assignment, Limits, TaskStatus } from '../contracts.js'
import type { Publish } from '../event/stream.js'
import { check } from '../common.js'
import { viewDefaults, type ViewRecord } from '../schema/context.js'

import { terminal, wake, type State } from './state.js'

/** Expose task state and readiness helpers alongside registry operations. */
export * from './state.js'

/** Maintain task identity, ownership and lifecycle notifications for one runtime. */
export function createRegistry(
    limits: Limits,
    publish: Publish,
    archive?: ReturnType<typeof createArchive>,
    maxStoreBytes: number = viewDefaults.max_store_bytes,
) {
    const states = new Map<string, State>()

    /** Resolve a live task ID or throw NOT_FOUND. */
    function get(id: string) {
        const state = states.get(id)
        check(state, 'Unknown task', 'NOT_FOUND')
        return state
    }

    /** Authorize an operation on a direct child of the specified parent. */
    function child(parent: State, tid: string) {
        check(parent.children.has(tid), 'Direct child required', 'DENIED')
        return get(tid)
    }

    /** Resolve the owning task, returning undefined at the kernel root. */
    function parent(s: State) {
        return s.task.parent_tid ? get(s.task.parent_tid) : undefined
    }

    /** Update status, emit safe metadata and wake task and parent waiters. */
    function transition(s: State, status: TaskStatus) {
        s.task.status = status
        publish({
            type: 'task_' + (status === 'running' ? 'started' : status),
            tid: s.task.tid,
            kernel_tid: s.task.kernel_tid,
            parent_tid: s.task.parent_tid,
            error_code: s.task.error_code,
            workspace_id: s.task.workspace_id,
            deliverable: s.task.deliverable,
        })
        wake(s)
        const p = parent(s)
        if (p) {
            wake(p)
        }
    }

    /** Resolve the state's direct child IDs to their live registry entries. */
    function children(s: State) {
        return [...s.children].map(get)
    }

    /** Return all registered tasks or only those belonging to one kernel. */
    function family(id?: string) {
        return [...states.values()].filter((s) => id === undefined || s.task.kernel_tid === id)
    }

    /** Check nesting depth and concurrent family size before allocation. */
    function capacity(p?: State) {
        let depth = 0
        for (let a = p; a; a = parent(a)) {
            depth++
        }
        check(depth <= limits.depth, 'Depth exceeded', 'LIMIT')
        if (p) {
            const active = family(p.task.kernel_tid).filter((s) => !terminal(s))
            check(active.length < limits.active, 'Too many tasks', 'LIMIT')
        }
    }

    /** Initialize a task, attach it to its parent and publish its creation. */
    function add(
        input: Assignment,
        workspace_id: string,
        model: string,
        prior: MessageList,
        assignment: MessageList,
        p?: State,
        priorViews: readonly ViewRecord[] = [],
    ) {
        const state = initialize(
            input,
            workspace_id,
            model,
            prior,
            assignment,
            p,
            archive,
            maxStoreBytes,
            priorViews,
        )
        const { tid } = state.task
        states.set(tid, state)
        p?.children.add(tid)
        transition(state, 'created')
        return state
    }

    /** Drop registry entries for a kernel family after authorized cleanup. */
    function forget(id: string) {
        family(id).forEach((s) => states.delete(s.task.tid))
    }
    return { forget, family, children, get, child, parent, capacity, add, transition }
}

/** Provides stable task lookup and ownership checks for the engine and syscalls. */
export type Registry = ReturnType<typeof createRegistry>
