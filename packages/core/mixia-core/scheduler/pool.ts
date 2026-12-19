import type { AgentFactory, AssignmentIdentity, Limits } from '../contracts.js'
import { check, runtimeError, uuid } from '../common.js'
import type { State } from '../task/state.js'

/** Exclusive access to one agent until its current decision settles. */
export interface TurnLease {
    execute: ReturnType<AgentFactory>['execute']
    release: () => void
}

/** Capacity remains occupied during teardown. Idle agents are reclaimable between turns. */
interface Lease {
    state: State
    identity: AssignmentIdentity
    agent: ReturnType<AgentFactory>
    running: boolean
    timer?: NodeJS.Timeout
    closing?: Promise<void>
}

/** Keep dedicated kernels and an elastic, bounded set of private worker processes. */
export function createPool(
    limits: Limits,
    open: AgentFactory,
    notify: () => void,
    fail: (s: State, error: Error) => void,
) {
    const agents = new Map<string, Lease>()
    const workers = new Map<number, Lease>()
    let maximum = limits.workers

    /** Return capacity only after the old process and its IPC channel are gone. */
    function retire(lease: Lease) {
        if (lease.closing) {
            return lease.closing
        }
        clearTimeout(lease.timer)
        const { tid, slot } = lease.identity
        lease.closing = Promise.resolve()
            .then(() => lease.agent.close())
            .catch(() => {
                fail(lease.state, runtimeError('AGENT_FAILED', 'Agent shutdown failed'))
            })
            .finally(() => {
                agents.delete(tid)
                if (slot !== undefined) {
                    workers.delete(slot)
                }
                notify()
            })
        return lease.closing
    }

    /** Close the task's current assignment on submission, failure or cancellation. */
    function close(tid: string) {
        const lease = agents.get(tid)
        return lease ? retire(lease) : Promise.resolve()
    }

    /** Reuse the lowest vacant number even when a higher slot survived a shrink. */
    function freeSlot() {
        let slot = 0
        while (workers.has(slot)) {
            slot++
        }
        return slot
    }

    /** Report failure only for the current generation, never a superseded assignment. */
    function start(s: State, slot?: number) {
        const { tid, kernel_tid } = s.task
        const identity = { tid, kernel_tid, assignment: uuid(), slot }
        const agent = open({ ...identity }, (error) => {
            const current = agents.get(tid)
            if (current?.identity === identity && !current.closing) {
                fail(s, error)
            }
        })
        const lease: Lease = { state: s, identity, agent, running: false }
        agents.set(tid, lease)
        if (slot !== undefined) {
            workers.set(slot, lease)
        }
        return lease
    }

    /** Reclaim idle slots in parallel, discounting pending exits and preserving warm queued agents. */
    function reclaim(demand = 0, queued = new Set<string>()) {
        const live = [...workers.entries()].filter(([, lease]) => !lease.closing)
        const excess = live.length + demand - maximum
        if (excess <= 0) {
            return
        }
        live.filter(([, lease]) => !lease.running)
            .sort(
                ([a, first], [b, second]) =>
                    Number(queued.has(first.identity.tid)) - Number(queued.has(second.identity.tid)) || b - a,
            )
            .slice(0, excess)
            .forEach(([, lease]) => void retire(lease))
    }

    /** Allow an idle worker to be reclaimed immediately for a different task. */
    function idle(lease: Lease) {
        lease.running = false
        const { slot } = lease.identity
        if (slot === undefined || lease.closing) {
            return
        }
        reclaim()
        if (lease.closing) {
            return
        }
        lease.timer = setTimeout(() => void retire(lease), limits.workerIdleMs)
        lease.timer.unref()
    }

    /** Reserve capacity only for waiting tasks without a reusable assignment. */
    function makeRoom(queued: Set<string>) {
        const demand = [...queued].filter((tid) => !agents.has(tid)).length
        reclaim(demand, queued)
    }

    /** Skip assignments that cannot be reused until the current operation settles. */
    function available(s: State) {
        const lease = agents.get(s.task.tid)
        return !lease?.closing && !lease?.running
    }

    /** Reuse an agent only for its original task. A missing lease signals backpressure. */
    function acquire(s: State): TurnLease | undefined {
        let lease = agents.get(s.task.tid)
        if (!available(s) || (s.task.parent_tid && status().busy >= maximum)) {
            return
        }
        if (!lease && s.task.parent_tid && workers.size >= maximum) {
            return
        }
        lease ??= start(s, s.task.parent_tid ? freeSlot() : undefined)
        clearTimeout(lease.timer)
        lease.running = true
        return {
            execute: lease.agent.execute,
            /** Make this slot reclaimable after the current decision. */
            release: () => idle(lease),
        }
    }

    /** Drain only excess slots at safe boundaries, leaving running jobs undisturbed. */
    function resize(size: number) {
        check(Number.isSafeInteger(size) && size > 0, 'Expected positive worker capacity')
        maximum = size
        reclaim()
        notify()
    }

    /** Report aggregate capacity without exposing agent context or task ownership. */
    function status() {
        return {
            maximum,
            allocated: workers.size,
            busy: [...workers.values()].filter((lease) => lease.running).length,
        }
    }

    return { acquire, available, makeRoom, close, resize, status }
}
