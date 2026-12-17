import { notifyAll } from '../shared/values.js'
import type { Limits } from '../contracts.js'
import { runtimeError } from '../common.js'

/** Limit simultaneous inference globally and per model without holding slots during tools. */
export function createScheduler(limits: Limits) {
    let running = 0
    const counts = new Map<string, number>()
    const pending = new Set<() => void>()

    /** Wait for capacity and return the release function for one inference. */
    return (model: string, signal: AbortSignal) =>
        new Promise<() => void>((resolve, reject) => {
            /** Remove an aborted request from the queue and reject its promise. */
            const cancel = () => {
                pending.delete(start)
                reject(runtimeError('CANCELLED', 'Cancelled'))
            }

            /** Claim a slot when both limits allow it and wake waiters when released. */
            function start() {
                if (signal.aborted) {
                    return cancel()
                }
                const count = counts.get(model) ?? 0
                if (running >= limits.concurrency || count >= limits.perModel) {
                    return
                }
                pending.delete(start)
                signal.removeEventListener('abort', cancel)
                running++
                counts.set(model, count + 1)
                resolve(() => {
                    running--
                    counts.set(model, counts.get(model)! - 1)
                    notifyAll(pending)
                })
            }
            pending.add(start)
            signal.addEventListener('abort', cancel, { once: true })
            start()
        })
}
