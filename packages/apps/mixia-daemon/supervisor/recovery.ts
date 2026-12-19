import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { checkRpc } from 'mixia-rpc'
import { writeJsonAtomic } from '../versions/registry.js'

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
})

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
    /** Record a newly started or resumed kernel ID so crashes can identify it. */
    trackKernelStart(tid: string): Promise<void>
    /** Update active kernel tracking from operational runtime.event notifications. */
    trackRuntimeEvent(event: Record<string, unknown>): Promise<void>
    /** Record newly discovered interrupted sessions and clear stale active kernel markers. */
    markInterrupted(
        sessions: readonly SessionSummary[],
        reason: string,
        now?: number,
    ): Promise<InterruptedSessionRecord[]>
    /** Clear an interrupted session record if present (e.g. after session.resume or history.delete). */
    clear(tid: string): Promise<boolean>
    /** Explicitly dismiss an interrupted session record, throwing NOT_FOUND if absent. */
    dismiss(tid: string): Promise<void>
}

const terminalEventTypes = new Set(['task_accepted', 'task_cancelled', 'task_failed'])

/** Load or initialize the persisted daemon recovery store at state.json. */
export async function createRecoveryStore(stateFile: string): Promise<RecoveryStore> {
    const activeKernels = new Set<string>()
    const interrupted = new Map<string, InterruptedSessionRecord>()

    try {
        const raw = JSON.parse(await readFile(stateFile, 'utf8')) as unknown
        const parsed = stateFileSchema.safeParse(raw)
        if (parsed.success) {
            parsed.data.active_kernels.forEach((tid) => activeKernels.add(tid))
            parsed.data.interrupted_sessions.forEach((record) => interrupted.set(record.tid, record))
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
        }
    }

    /** Atomically save active kernels and interrupted session records to disk. */
    async function persist() {
        await writeJsonAtomic(stateFile, {
            active_kernels: [...activeKernels].sort(),
            interrupted_sessions: [...interrupted.values()].sort(
                (a, b) => b.interrupted_at - a.interrupted_at,
            ),
        })
    }

    /** Record a newly started kernel ID and persist the update. */
    async function trackKernelStart(tid: string) {
        if (activeKernels.has(tid)) {
            return
        }
        activeKernels.add(tid)
        await persist()
    }

    /** Synchronize active kernel membership from runtime.event lifecycle notifications. */
    async function trackRuntimeEvent(event: Record<string, unknown>) {
        const type = typeof event.type === 'string' ? event.type : ''
        const tid = typeof event.tid === 'string' ? event.tid : ''
        const kernelTid = typeof event.kernel_tid === 'string' ? event.kernel_tid : ''
        if (!tid || tid !== kernelTid) {
            return
        }
        if (type === 'task_created' && !activeKernels.has(tid)) {
            activeKernels.add(tid)
            await persist()
            return
        }
        if (terminalEventTypes.has(type) && activeKernels.delete(tid)) {
            await persist()
        }
    }

    /** Persist newly discovered interrupted sessions and return only the newly added entries. */
    async function markInterrupted(
        sessions: readonly SessionSummary[],
        reason: string,
        now = Date.now(),
    ): Promise<InterruptedSessionRecord[]> {
        const added: InterruptedSessionRecord[] = []
        sessions.forEach((session) => {
            if (!interrupted.has(session.tid)) {
                const record: InterruptedSessionRecord = {
                    tid: session.tid,
                    workspace_id: session.workspace_id,
                    status: session.status,
                    interrupted_at: now,
                    reason,
                }
                interrupted.set(session.tid, record)
                added.push(record)
            }
        })
        const hadActive = activeKernels.size > 0
        activeKernels.clear()
        if (added.length > 0 || hadActive) {
            await persist()
        }
        return added
    }

    /** Remove a session from the interrupted set if present. */
    async function clear(tid: string): Promise<boolean> {
        if (!interrupted.delete(tid)) {
            return false
        }
        await persist()
        return true
    }

    /** Explicitly dismiss an interrupted session or raise NOT_FOUND. */
    async function dismiss(tid: string): Promise<void> {
        const removed = await clear(tid)
        checkRpc(removed, 'Unknown interrupted session: ' + tid, 'NOT_FOUND')
    }

    return {
        /** Return all persisted interrupted sessions sorted newest first. */
        list: () => [...interrupted.values()].sort((a, b) => b.interrupted_at - a.interrupted_at),
        /** Return the snapshot of kernel IDs tracked as active. */
        activeKernelIds: () => [...activeKernels],
        trackKernelStart,
        trackRuntimeEvent,
        markInterrupted,
        clear,
        dismiss,
    }
}
