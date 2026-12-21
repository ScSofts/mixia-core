import { runtimeError } from '../common.js'
import type {
    ContainerOwnerKey,
    ExecutionLifecycleHooks,
    ProcessInventory,
    SlotReleaseReason,
    WorkerPoolStatus,
} from '../contracts.js'
import type { State } from '../task/state.js'
import type { ManagedAgentProcess } from './child.js'

/** Build the execution context binding a task to its worker slot or kernel owner. */
export function buildExecutionContext(s: State, assignment: string, slot?: number) {
    if (slot !== undefined) {
        return { owner: { kind: 'worker' as const, slot }, role: 'worker' as const, slot, assignment }
    }
    return { owner: { kind: 'kernel' as const, tid: s.task.tid }, role: 'kernel' as const, assignment }
}

/** Map a worker session outcome to the slot release lifecycle reason for host cleanup hooks. */
export function releaseReasonForOutcome(kind: string): SlotReleaseReason {
    if (kind === 'failed') {
        return 'failed'
    }
    if (kind === 'cancelled') {
        return 'cancelled'
    }
    if (kind === 'parked' || kind === 'yielded') {
        return 'reassigned'
    }
    return 'idle'
}

/** Safely invoke a host slot-release hook and report whether cleanup succeeded cleanly. */
export async function cleanupSlotEnvironment(
    hooks: ExecutionLifecycleHooks | undefined,
    slot: number,
    reason: SlotReleaseReason,
): Promise<boolean> {
    if (!hooks?.onSlotRelease) {
        return true
    }
    try {
        await hooks.onSlotRelease(slot, reason)
        return true
    } catch {
        return false
    }
}

/** Choose the lowest unused numeric worker slot index from the live slot map. */
export function nextSlotIndex(slots: ReadonlyMap<number, unknown>) {
    let slot = 0
    while (slots.has(slot)) {
        slot++
    }
    return slot
}

/** Select the lowest-index idle worker slot from the live pool if one is available. */
export function selectIdleSlot<T extends { slot: number; busy?: unknown }>(
    live: readonly T[],
): T | undefined {
    return live.filter((slot) => !slot.busy).sort((a, b) => a.slot - b.slot)[0]
}

/** Count how many live worker slots currently have an active assignment. */
export function countBusySlots<T extends { busy?: unknown }>(live: readonly T[]): number {
    return live.filter((slot) => Boolean(slot.busy)).length
}

/** Select idle worker slots exceeding the live maximum capacity, highest index first. */
export function excessIdleSlots<T extends { slot: number; busy?: unknown }>(
    live: readonly T[],
    maximum: number,
): T[] {
    const excess = live.length - maximum
    if (excess <= 0) {
        return []
    }
    return live
        .filter((slot) => !slot.busy)
        .sort((a, b) => b.slot - a.slot)
        .slice(0, excess)
}

/** Project live kernel and worker process maps into the public operational inventory snapshot. */
export function projectInventory(
    kernels: Iterable<{ state: State; proc: ManagedAgentProcess }>,
    slots: readonly { slot: number; proc: ManagedAgentProcess; busy?: { state: State } }[],
    pool: WorkerPoolStatus,
    describeOwner?: (
        owner: ContainerOwnerKey,
    ) => ReturnType<NonNullable<ExecutionLifecycleHooks['describeOwner']>>,
): ProcessInventory {
    return {
        kernels: [...kernels].map(({ state, proc }) => ({
            tid: state.task.tid,
            workspace_id: state.task.workspace_id,
            pid: proc.pid,
            status: state.task.status,
            ...(describeOwner ? { container: describeOwner({ kind: 'kernel', tid: state.task.tid }) } : {}),
        })),
        workers: [...slots]
            .sort((a, b) => a.slot - b.slot)
            .map(({ slot, proc, busy }) => ({
                slot,
                pid: proc.pid,
                busy: Boolean(busy),
                tid: busy?.state.task.tid ?? null,
                ...(describeOwner ? { container: describeOwner({ kind: 'worker', slot }) } : {}),
            })),
        pool,
    }
}

/** Wait for child startup while honoring immediate task cancellation. */
export async function awaitReady(proc: ManagedAgentProcess, signal: AbortSignal) {
    signal.throwIfAborted()
    /** Terminate a booting process immediately when its task is cancelled. */
    const onAbort = () => void proc.kill()
    signal.addEventListener('abort', onAbort, { once: true })
    try {
        await proc.ready
        signal.throwIfAborted()
    } finally {
        signal.removeEventListener('abort', onAbort)
    }
}

/** Represents one worker task waiting for a free or newly spawned worker process slot. */
export interface QueuedWorker<Slot> {
    state: State
    cancel: () => void
    resolve: (slot: Slot) => void
    reject: (error: unknown) => void
}

/**
 * Maintain fair per-kernel-family queues for waiting worker tasks.
 * Rotates served families to the back and withdraws cancelled waiters immediately.
 */
export function createWorkerQueue<Slot>() {
    const queues = new Map<string, Set<QueuedWorker<Slot>>>()
    let lastFamily: string | undefined

    /** Detach cancellation and remove one waiter from its kernel family queue. */
    function remove(entry: QueuedWorker<Slot>) {
        const { controller, task } = entry.state
        controller.signal.removeEventListener('abort', entry.cancel)
        const queue = queues.get(task.kernel_tid)
        queue?.delete(entry)
        if (queue && !queue.size) {
            queues.delete(task.kernel_tid)
        }
    }

    /** Move a served kernel family behind other waiting families. */
    function rotate(id: string) {
        const queue = queues.get(id)
        if (!queue) {
            return
        }
        queues.delete(id)
        queues.set(id, queue)
    }

    /** Enqueue one worker task and invoke onEnqueue so the pool can admit or park immediately. */
    function enqueue(state: State, onEnqueue: () => void): Promise<Slot> {
        const { signal } = state.controller
        const id = state.task.kernel_tid
        return new Promise<Slot>((resolve, reject) => {
            signal.throwIfAborted()
            const queue = queues.get(id) ?? new Set<QueuedWorker<Slot>>()
            queues.set(id, queue)
            /** Withdraw a queued worker immediately on task cancellation. */
            function cancel() {
                remove(entry)
                reject(runtimeError('CANCELLED', 'Cancelled'))
            }
            const entry: QueuedWorker<Slot> = { state, cancel, resolve, reject }
            queue.add(entry)
            signal.addEventListener('abort', cancel, { once: true })
            onEnqueue()
        })
    }

    /** Admit at most one waiting worker task when claim returns a ready slot. */
    function admit(claim: (state: State) => Slot | undefined): boolean {
        if (lastFamily) {
            rotate(lastFamily)
        }
        const firstQueue = [...queues.values()][0]
        const entry = firstQueue ? [...firstQueue][0] : undefined
        if (!entry) {
            return false
        }
        const slot = claim(entry.state)
        if (!slot) {
            return false
        }
        remove(entry)
        lastFamily = entry.state.task.kernel_tid
        rotate(lastFamily)
        entry.resolve(slot)
        return true
    }

    return {
        enqueue,
        admit,
        /** Report whether any worker task is currently waiting for a slot. */
        hasWaiting: () => queues.size > 0,
        /** Report whether another kernel family is queued behind the given family. */
        hasOtherFamily: (kernelTid: string) => [...queues.keys()].some((family) => family !== kernelTid),
    }
}
