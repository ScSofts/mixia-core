import { runtimeError } from '../common.js'
import type { Limits } from '../contracts.js'
import type { State } from '../task/state.js'

interface GateEntry {
    state: State
    cancel: () => void
    resolve: (release: () => void) => void
    reject: (error: unknown) => void
}

/**
 * Enforce global and per-model inference concurrency caps across live kernel and worker loops.
 * Rotates fairly across kernel families and withdraws aborted waiters immediately.
 */
export function createTurnGate(limits: Limits) {
    const counts = new Map<string, number>()
    const queues = new Map<string, Set<GateEntry>>()
    let running = 0
    let last: string | undefined

    /** Detach abort listener and remove an entry from its kernel family queue. */
    function remove(entry: GateEntry) {
        const { controller, task } = entry.state
        controller.signal.removeEventListener('abort', entry.cancel)
        const queue = queues.get(task.kernel_tid)
        queue?.delete(entry)
        if (queue && !queue.size) {
            queues.delete(task.kernel_tid)
        }
    }

    /** Move a served family to the tail so waiting families take the next turn. */
    function rotate(id: string) {
        const queue = queues.get(id)
        if (!queue) {
            return
        }
        queues.delete(id)
        queues.set(id, queue)
    }

    /** Admit one eligible waiter whose model has free per-model capacity. */
    function admit(entry: GateEntry) {
        const { model, task } = entry.state
        const count = counts.get(model) ?? 0
        if (count >= limits.perModel) {
            return false
        }
        remove(entry)
        last = task.kernel_tid
        rotate(last)
        running++
        counts.set(model, count + 1)
        let released = false
        entry.resolve(() => {
            if (released) {
                return
            }
            released = true
            running--
            const remaining = (counts.get(model) ?? 1) - 1
            if (remaining <= 0) {
                counts.delete(model)
            } else {
                counts.set(model, remaining)
            }
            drain()
        })
        return true
    }

    /** Rotate the last served family and admit at most one ready waiter. */
    function next() {
        if (last) {
            rotate(last)
        }
        return [...queues.values()].some((queue) => [...queue].some(admit))
    }

    /** Fill free global and per-model slots across queued families in rotation order. */
    function drain() {
        while (running < limits.concurrency && next()) {
            // Each pass admits one waiting turn.
        }
    }

    /** Wait until global and per-model inference capacity is available for this task. */
    function acquire(state: State): Promise<() => void> {
        const { signal } = state.controller
        const id = state.task.kernel_tid
        return new Promise<() => void>((resolve, reject) => {
            signal.throwIfAborted()
            const queue = queues.get(id) ?? new Set<GateEntry>()
            queues.set(id, queue)
            /** Withdraw a queued inference turn immediately on cancellation. */
            function cancel() {
                remove(entry)
                reject(runtimeError('CANCELLED', 'Cancelled'))
            }
            const entry: GateEntry = { state, cancel, resolve, reject }
            queue.add(entry)
            signal.addEventListener('abort', cancel, { once: true })
            drain()
        })
    }

    return { acquire }
}

/** Coordinates bounded global and per-model inference turns across active agent processes. */
export type TurnGate = ReturnType<typeof createTurnGate>
