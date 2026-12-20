import { runtimeError } from '../common.js'
import type { ProcessInventory, WorkerPoolStatus } from '../contracts.js'
import type { State } from '../task/state.js'
import type { ManagedAgentProcess } from './child.js'

/** Project live kernel and worker process maps into the public operational inventory snapshot. */
export function projectInventory(
    kernels: Iterable<{ state: State; proc: ManagedAgentProcess }>,
    slots: readonly { slot: number; proc: ManagedAgentProcess; busy?: { state: State } }[],
    pool: WorkerPoolStatus,
): ProcessInventory {
    return {
        kernels: [...kernels].map(({ state, proc }) => ({
            tid: state.task.tid,
            workspace_id: state.task.workspace_id,
            pid: proc.pid,
            status: state.task.status,
        })),
        workers: [...slots]
            .sort((a, b) => a.slot - b.slot)
            .map(({ slot, proc, busy }) => ({
                slot,
                pid: proc.pid,
                busy: Boolean(busy),
                tid: busy?.state.task.tid ?? null,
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
