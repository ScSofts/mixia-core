import { runtimeError } from '../common.js'
import type { AgentFactory, Limits } from '../contracts.js'
import type { State } from '../task/state.js'
import { createPool, type TurnLease } from './pool.js'

/** One queued inference with its cancellation hook and exclusive turn lease. */
interface Entry {
    state: State
    cancel: () => void
    resolve: (turn: TurnLease) => void
    reject: (error: unknown) => void
}

/** Admit eligible kernel families in rotation, claiming model and agent capacity together. */
export function createScheduler(limits: Limits, open: AgentFactory, fail: (s: State, error: Error) => void) {
    const counts = new Map<string, number>()
    const queues = new Map<string, Set<Entry>>()
    const workerFamilies = new Set<string>()
    let lastWorker: string | undefined
    let running = 0
    let last: string | undefined
    const pool = createPool(limits, open, drain, fail)

    /** Detach cancellation before handing ownership to the executing task. */
    function remove(entry: Entry) {
        const { controller, task } = entry.state
        controller.signal.removeEventListener('abort', entry.cancel)
        const queue = queues.get(task.kernel_tid)!
        queue.delete(entry)
        if (![...queue].some((item) => item.state.task.parent_tid)) {
            workerFamilies.delete(task.kernel_tid)
        }
        if (!queue.size) {
            queues.delete(task.kernel_tid)
        }
    }

    /** Check both model capacity and whether a previous assignment has drained. */
    function eligible({ state }: Entry) {
        return (counts.get(state.model) ?? 0) < limits.perModel && pool.available(state)
    }

    /** Choose a worker independently of dedicated kernel turns during eviction. */
    function nextWorker() {
        if (lastWorker && workerFamilies.delete(lastWorker)) {
            workerFamilies.add(lastWorker)
        }
        return [...workerFamilies].find((id) =>
            [...queues.get(id)!].some((entry) => entry.state.task.parent_tid && eligible(entry)),
        )
    }

    /** Skip saturated models without blocking another eligible task in this family. */
    function admit(entry: Entry, worker: string | undefined) {
        const { model, task } = entry.state
        const count = counts.get(model) ?? 0
        if (!eligible(entry) || (task.parent_tid && task.kernel_tid !== worker)) {
            return false
        }
        try {
            const lease = pool.acquire(entry.state)
            if (!lease) {
                return false
            }
            remove(entry)
            if (task.parent_tid) {
                lastWorker = task.kernel_tid
            }
            last = task.kernel_tid
            rotate(last)
            running++
            counts.set(model, count + 1)
            entry.resolve({
                execute: lease.execute,
                /** Release the turn before any tool, approval or child join can block. */
                release() {
                    running--
                    const remaining = counts.get(model)! - 1
                    counts.set(model, remaining)
                    if (!remaining) {
                        counts.delete(model)
                    }
                    lease.release()
                    drain()
                },
            })
        } catch (error) {
            remove(entry)
            entry.reject(error)
        }
        return true
    }

    /** Move a served family behind every family that has not yet had a turn. */
    function rotate(id: string) {
        const queue = queues.get(id)
        if (queue) {
            queues.delete(id)
            queues.set(id, queue)
        }
    }

    /** Give new arrivals a turn before repeating the last family when possible. */
    function next() {
        if (last) {
            rotate(last)
        }
        const worker = nextWorker()
        return [...queues.values()].some((queue) => [...queue].some((entry) => admit(entry, worker)))
    }

    /** Bound simultaneous evictions by remaining global and per-model inference capacity. */
    function waitingWorkers() {
        const waiting = new Set<string>()
        const reserved = new Map(counts)
        /** Reserve at most one future inference turn per queued worker. */
        function reserve({ state }: Entry) {
            const count = reserved.get(state.model) ?? 0
            if (!state.task.parent_tid || count >= limits.perModel || !pool.available(state)) {
                return
            }
            waiting.add(state.task.tid)
            reserved.set(state.model, count + 1)
        }
        const pending = [...workerFamilies].flatMap((id) => [...queues.get(id)!])
        pending.some((entry) => {
            reserve(entry)
            return waiting.size >= limits.concurrency - running
        })
        return waiting
    }

    /** Fill available slots until all remaining requests are constrained. */
    function drain() {
        while (running < limits.concurrency && next()) {
            // Each successful pass consumes one pending entry.
        }
        if (workerFamilies.size && running < limits.concurrency) {
            pool.makeRoom(waitingWorkers())
        }
    }

    /** Queue without consuming a process or model slot until both are available. */
    function acquire(state: State) {
        const { signal } = state.controller
        const id = state.task.kernel_tid
        return new Promise<TurnLease>((resolve, reject) => {
            signal.throwIfAborted()
            const queue = queues.get(id) ?? new Set<Entry>()
            queues.set(id, queue)
            /** Withdraw a queued turn immediately, including during process teardown. */
            function cancel() {
                remove(entry)
                reject(runtimeError('CANCELLED', 'Cancelled'))
            }
            const entry = { state, resolve, reject, cancel }
            queue.add(entry)
            if (state.task.parent_tid) {
                workerFamilies.add(id)
            }
            signal.addEventListener('abort', cancel, { once: true })
            drain()
        })
    }

    return { acquire, close: pool.close, workers: { resize: pool.resize, status: pool.status } }
}

/** Schedules task turns independently from syscall and storage execution. */
export type Scheduler = ReturnType<typeof createScheduler>
