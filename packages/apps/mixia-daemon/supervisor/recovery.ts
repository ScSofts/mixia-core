import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { TERMINAL_TASK_STATUSES } from 'mixia-core'
import { checkRpc } from 'mixia-rpc'
import { createJsonStore } from '../storage/json.js'

const interruptedSessionSchema = z.strictObject({
    tid: z.string().min(1),
    workspace_id: z.string().min(1),
    status: z.string().min(1),
    interrupted_at: z.int().nonnegative(),
    reason: z.string().min(1),
})

const stateFileSchema = z.strictObject({
    active_kernels: z.array(z.string().min(1)).default([]),
    interrupted_sessions: z.array(interruptedSessionSchema).default([]),
    resolved_sessions: z.array(z.string().min(1)).default([]),
})

/** Session IDs are unique across task trees. A resolved ID stays suppressed until history deletion. */
type RecoveryState = z.infer<typeof stateFileSchema>

/** Describes one checkpointed session interrupted by an unexpected core exit or restart. */
export type InterruptedSessionRecord = z.infer<typeof interruptedSessionSchema>

/** Minimal session summary returned by mixia-core's session.list RPC method. */
export interface SessionSummary {
    tid: string
    workspace_id: string
    created_at: number
    status: string
}

/** Tracks live kernel IDs and persists recoverable interrupted sessions across restarts. */
export interface RecoveryStore {
    /** Return all currently tracked interrupted sessions requiring explicit client session.resume. */
    list(): InterruptedSessionRecord[]
    /** Return kernel IDs recorded as active prior to the latest transition. */
    activeKernelIds(): string[]
    /** Track the new kernel, resolving its source checkpoint in the same commit on resume. */
    trackKernelStart(tid: string, resumedFrom?: string): Promise<void>
    /** Update active kernel tracking from operational runtime.event notifications. */
    trackRuntimeEvent(event: Record<string, unknown>): Promise<void>
    /** Record newly discovered interrupted sessions and clear stale active kernel markers. */
    markInterrupted(
        sessions: readonly SessionSummary[],
        reason: string,
        now?: number,
    ): Promise<InterruptedSessionRecord[]>
    /** Resolve a pending interruption, returning false if the ID was not pending. */
    clear(tid: string): Promise<boolean>
    /** Remove all markers after the underlying history has been deleted. */
    forget(tid: string): Promise<void>
    /** Wait for previously queued writes before stopping or starting a core process. */
    flush(): Promise<void>
    /** Explicitly dismiss an interrupted session record, throwing NOT_FOUND if absent. */
    dismiss(tid: string): Promise<void>
}

const terminalEventTypes = new Set<string>(TERMINAL_TASK_STATUSES.map((status) => 'task_' + status))

/** Accept older state files without resolutions and reject invalid snapshots before overwriting them. */
async function loadState(file: string): Promise<RecoveryState> {
    try {
        const parsed = stateFileSchema.safeParse(JSON.parse(await readFile(file, 'utf8')))
        checkRpc(parsed.success, 'Invalid daemon recovery state', 'CONFIG')
        return parsed.data
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
        }
        return stateFileSchema.parse({})
    }
}

/** Drop a kernel from active tracking without touching its checkpoint or conversation. */
function finish(state: RecoveryState, tid: string): RecoveryState {
    if (!state.active_kernels.includes(tid)) {
        return state
    }
    return { ...state, active_kernels: state.active_kernels.filter((id) => id !== tid) }
}

/** Remove live and pending metadata when a session is resolved or its history is deleted. */
function removePending(state: RecoveryState, tid: string): RecoveryState {
    return {
        ...finish(state, tid),
        interrupted_sessions: state.interrupted_sessions.filter((record) => record.tid !== tid),
    }
}

/** Retain only the source ID so future scans skip the unchanged non-terminal checkpoint. */
function resolveSession(state: RecoveryState, tid: string): RecoveryState {
    if (state.resolved_sessions.includes(tid)) {
        return state
    }
    return {
        ...removePending(state, tid),
        resolved_sessions: [...state.resolved_sessions, tid],
    }
}

/** Build new interruption records once per unresolved checkpoint, preserving the original discovery time. */
function discover(state: RecoveryState, sessions: readonly SessionSummary[], reason: string, now: number) {
    const seen = new Set(state.resolved_sessions)
    state.interrupted_sessions.forEach((record) => seen.add(record.tid))
    const added: InterruptedSessionRecord[] = []
    sessions.forEach(add)
    return added

    /** Reserve a unique ID before including its operational metadata. */
    function add({ tid, workspace_id, status }: SessionSummary) {
        if (seen.has(tid)) {
            return
        }
        seen.add(tid)
        added.push({ tid, workspace_id, status, interrupted_at: now, reason })
    }
}

/** Load one recovery store per daemon home and serialize changes to its private state file. */
export async function createRecoveryStore(stateFile: string): Promise<RecoveryStore> {
    const store = createJsonStore(stateFile, await loadState(stateFile))

    /** Resolve the original checkpoint even when the new task_created event preceded the RPC reply. */
    function trackKernelStart(tid: string, resumedFrom?: string) {
        return store.update((current) => {
            const state = resumedFrom ? resolveSession(current, resumedFrom) : current
            const next = state.active_kernels.includes(tid)
                ? state
                : { ...state, active_kernels: [...state.active_kernels, tid].sort() }
            return { state: next, result: undefined }
        })
    }

    /** Process kernel events in arrival order, ignoring child tasks and unrelated notifications. */
    async function trackRuntimeEvent(event: Record<string, unknown>) {
        const { type, tid, kernel_tid } = event
        if (typeof tid !== 'string' || !tid || tid !== kernel_tid || typeof type !== 'string') {
            return
        }
        if (type === 'task_created') {
            return trackKernelStart(tid)
        }
        if (terminalEventTypes.has(type)) {
            await store.update((current) => ({ state: finish(current, tid), result: undefined }))
        }
    }

    /** Consume the prior process's active markers and publish only newly discovered interruptions. */
    function markInterrupted(sessions: readonly SessionSummary[], reason: string, now = Date.now()) {
        return store.update((current) => {
            const added = discover(current, sessions, reason, now)
            const state =
                added.length || current.active_kernels.length
                    ? {
                          ...current,
                          active_kernels: [],
                          interrupted_sessions: [...current.interrupted_sessions, ...added],
                      }
                    : current
            return { state, result: structuredClone(added) }
        })
    }

    /** Resolve a pending ID exactly once, including when two clients dismiss it concurrently. */
    function clear(tid: string) {
        return store.update((current) => {
            const pending = current.interrupted_sessions.some((record) => record.tid === tid)
            return { state: pending ? resolveSession(current, tid) : current, result: pending }
        })
    }

    /** Remove both pending and resolved metadata once the original checkpoint no longer exists. */
    function forget(tid: string) {
        return store.update((current) => ({
            state: {
                ...removePending(current, tid),
                resolved_sessions: current.resolved_sessions.filter((id) => id !== tid),
            },
            result: undefined,
        }))
    }

    /** Explicitly dismiss an interrupted session or raise NOT_FOUND. */
    async function dismiss(tid: string) {
        checkRpc(await clear(tid), 'Unknown interrupted session: ' + tid, 'NOT_FOUND')
    }

    return {
        /** Return detached interruption metadata sorted newest first. */
        list: () =>
            structuredClone(store.read().interrupted_sessions).sort(
                (a, b) => b.interrupted_at - a.interrupted_at,
            ),
        /** Return kernel IDs from the last committed snapshot. */
        activeKernelIds: () => [...store.read().active_kernels],
        trackKernelStart,
        trackRuntimeEvent,
        markInterrupted,
        clear,
        forget,
        dismiss,
        flush: store.flush,
    }
}
