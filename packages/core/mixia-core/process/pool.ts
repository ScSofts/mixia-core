import { check } from '../common.js'
import type {
    AgentRole,
    Limits,
    LogSink,
    ProcessAgentsConfig,
    ProcessInventory,
    WorkerPoolStatus,
} from '../contracts.js'
import type { CompactOptions } from '../schema/context.js'
import type { BatchContextSyscall } from '../syscall/names.js'
import type { State } from '../task/state.js'
import { runProcessSession, type BridgeContext, type ProcessSession } from './bridge.js'
import { spawnAgentProcess, type ManagedAgentProcess } from './child.js'
import { logProcessSpawn } from './log-pipe.js'
import type { InitMessage } from './protocol.js'
import { awaitReady, createWorkerQueue, projectInventory } from './queue.js'

interface KernelRecord {
    state: State
    proc: ManagedAgentProcess
}

interface WorkerSlot {
    slot: number
    proc: ManagedAgentProcess
    busy?: { state: State; session?: ProcessSession }
    timer?: ReturnType<typeof setTimeout>
    closing?: Promise<void>
}

/** Static initialization fields shared across all kernel and worker child processes. */
export type InitTemplate = Omit<InitMessage, 'type' | 'role' | 'settings'>

/** Dependencies required to coordinate dedicated kernel processes and a reusable worker pool. */
export interface ProcessPoolDependencies {
    config: ProcessAgentsConfig
    limits: Limits
    init: () => InitTemplate
    bridge: Omit<BridgeContext, 'shouldYield' | 'hasWaitingWorker'>
    onLog?: LogSink
}

/**
 * Manage dedicated kernel child processes and a bounded pool of reusable worker processes.
 * Idle worker processes remain warm across tasks and receive fresh context and ability
 * permissions on each assignment without re-forking.
 */
export function createProcessPool(deps: ProcessPoolDependencies) {
    const kernels = new Map<string, KernelRecord>()
    const workers = new Map<number, WorkerSlot>()
    const sessions = new Map<string, ProcessSession>()
    const queue = createWorkerQueue<WorkerSlot>()
    let maximum = deps.limits.workers

    /** Build one role-specific init frame carrying provider settings and current static catalogs. */
    function initMessage(role: AgentRole): InitMessage {
        return { type: 'init', role, settings: deps.config.settings, ...deps.init() }
    }

    /** Return all active non-closing worker slots currently in the pool. */
    function liveSlots() {
        return [...workers.values()].filter((slot) => !slot.closing)
    }

    /** Report aggregate worker pool capacity without leaking task or context details. */
    function status(): WorkerPoolStatus {
        const live = liveSlots()
        const busy = live.filter((slot) => Boolean(slot.busy)).length
        return { maximum, allocated: live.length, busy }
    }

    /** Report live managed kernel processes, worker slots and pool capacity for daemon inspection. */
    function processes(): ProcessInventory {
        return projectInventory(kernels.values(), liveSlots(), status())
    }

    /** Choose the lowest unused numeric worker slot index. */
    function nextSlotIndex() {
        let slot = 0
        while (workers.has(slot)) {
            slot++
        }
        return slot
    }

    /** Close one worker process gracefully or forcefully and reclaim its slot on exit. */
    function retireSlot(slot: WorkerSlot, force = false) {
        if (slot.closing) {
            return slot.closing
        }
        clearTimeout(slot.timer)
        slot.busy = undefined
        slot.closing = (force ? slot.proc.kill() : slot.proc.gracefulClose()).finally(() => {
            workers.delete(slot.slot)
            drainQueue()
        })
        return slot.closing
    }

    /** Attach idle process handlers that silently drop a crashed or rogue idle worker. */
    function attachIdleHandlers(slot: WorkerSlot) {
        slot.proc.setHandlers({
            /** Drop any idle worker that emits unsolicited messages. */
            onMessage: () => void retireSlot(slot, true),
            /** Remove a dead idle worker without failing any task. */
            onFailure: () => void retireSlot(slot, true),
        })
    }

    /** Retire idle worker slots above the live maximum capacity, highest slot index first. */
    function reclaimExcess() {
        const live = liveSlots()
        const excess = live.length - maximum
        if (excess <= 0) {
            return
        }
        live.filter((slot) => !slot.busy)
            .sort((a, b) => b.slot - a.slot)
            .slice(0, excess)
            .forEach((slot) => void retireSlot(slot, false))
    }

    /** Pick an existing idle warm worker process or fork a fresh one within capacity. */
    function claimSlot(state: State): WorkerSlot | undefined {
        const live = liveSlots()
        if (live.filter((slot) => Boolean(slot.busy)).length >= maximum) {
            return undefined
        }
        const idle = live.filter((slot) => !slot.busy).sort((a, b) => a.slot - b.slot)[0]
        if (idle) {
            clearTimeout(idle.timer)
            idle.busy = { state }
            return idle
        }
        if (workers.size >= maximum) {
            return undefined
        }
        const index = nextSlotIndex()
        const proc = spawnAgentProcess(
            deps.config.worker,
            initMessage('worker'),
            deps.config.deadlineMs,
            {
                /** Ignore late messages until the slot binds its first assignment. */
                onMessage: () => undefined,
                /** Remove a worker that exits before becoming ready. */
                onFailure: () => void retireSlot(created, true),
            },
            { slot: index, onLog: deps.onLog },
        )
        const created: WorkerSlot = { slot: index, proc, busy: { state } }
        workers.set(index, created)
        logProcessSpawn(deps.onLog, 'worker', proc.pid, state.task.tid, state.task.kernel_tid, {
            slot: index,
        })
        return created
    }

    /** Fill available worker slots from the wait queue and park waiting slots if needed. */
    function drainQueue() {
        while (queue.admit(claimSlot)) {
            // Each pass hands one warm or fresh worker slot to a waiting task.
        }
        if (queue.hasWaiting()) {
            liveSlots().forEach((slot) => slot.busy?.session?.requestPark())
        }
    }

    /** Return a worker process to the idle pool (or retire it on error, shrink or idle timeout). */
    function releaseSlot(slot: WorkerSlot, discard: boolean) {
        if (discard || slot.proc.isStopped()) {
            void retireSlot(slot, true)
            return
        }
        slot.busy = undefined
        attachIdleHandlers(slot)
        reclaimExcess()
        if (slot.closing) {
            return
        }
        slot.timer = setTimeout(() => void retireSlot(slot, false), deps.limits.workerIdleMs)
        slot.timer.unref()
        drainQueue()
    }

    const bridgeContext: BridgeContext = {
        ...deps.bridge,
        /** Yield a worker at turn boundaries when pool capacity shrank or another family waits. */
        shouldYield: (s) =>
            liveSlots().filter((slot) => Boolean(slot.busy)).length > maximum ||
            queue.hasOtherFamily(s.task.kernel_tid),
        /** Report whether any worker tasks are queued waiting for a reusable worker slot. */
        hasWaitingWorker: queue.hasWaiting,
    }

    /** Run one worker assignment segment and return true once the worker finishes or cancels. */
    async function runWorkerStep(s: State): Promise<boolean> {
        const slot = await queue.enqueue(s, drainQueue)
        try {
            await awaitReady(slot.proc, s.controller.signal)
        } catch (error) {
            releaseSlot(slot, true)
            throw error
        }
        const session = runProcessSession(slot.proc, s, bridgeContext)
        slot.busy = { state: s, session }
        sessions.set(s.task.tid, session)
        const outcome = await session.finished
        sessions.delete(s.task.tid)
        releaseSlot(slot, outcome.kind === 'failed' || outcome.kind === 'cancelled')
        if (outcome.kind === 'failed') {
            throw outcome.error
        }
        if (outcome.kind === 'parked') {
            await outcome.resume
        }
        return outcome.kind === 'completed' || outcome.kind === 'cancelled'
    }

    /** Run one worker task across one or more reusable worker process assignments until done. */
    async function runWorker(s: State) {
        let done = false
        while (!done && !s.controller.signal.aborted) {
            done = await runWorkerStep(s)
        }
    }

    /** Run one root kernel task inside its own dedicated kernel child process. */
    async function runKernel(s: State) {
        const proc = spawnAgentProcess(
            deps.config.kernel,
            initMessage('kernel'),
            deps.config.deadlineMs,
            {
                /** Reject unsolicited frames before the kernel session attaches. */
                onMessage: () => void proc.kill(),
                /** Startup failures propagate through awaitReady. */
                onFailure: () => undefined,
            },
            { onLog: deps.onLog },
        )
        kernels.set(s.task.tid, { state: s, proc })
        logProcessSpawn(deps.onLog, 'kernel', proc.pid, s.task.tid, s.task.kernel_tid, {
            workspace_id: s.task.workspace_id,
        })
        try {
            await awaitReady(proc, s.controller.signal)
            const session = runProcessSession(proc, s, bridgeContext)
            sessions.set(s.task.tid, session)
            const outcome = await session.finished
            sessions.delete(s.task.tid)
            if (outcome.kind === 'failed') {
                throw outcome.error
            }
        } finally {
            sessions.delete(s.task.tid)
            await proc.gracefulClose()
            kernels.delete(s.task.tid)
        }
    }

    /** Resize maximum worker process capacity and retire excess idle slots cleanly. */
    function resize(size: number) {
        check(Number.isSafeInteger(size) && size > 0, 'Expected positive worker capacity')
        maximum = size
        reclaimExcess()
        drainQueue()
    }

    /** Close all remaining idle worker processes during runtime shutdown. */
    async function closeIdle() {
        await Promise.all([...workers.values()].map((slot) => retireSlot(slot, false)))
    }

    /** Run a task in either its dedicated kernel process or the reusable worker pool. */
    const run = (s: State) => (s.task.parent_tid ? runWorker(s) : runKernel(s))

    return {
        run,
        resize,
        status,
        processes,
        closeIdle,
        /** Push updated ability permissions immediately to a live child process if active. */
        notifyAuthority: (tid: string) => sessions.get(tid)?.pushAuthority(),
        /** Execute manual context compaction inside an active child process when present. */
        compactLive: (tid: string, options: CompactOptions) => sessions.get(tid)?.runCompact(options),
        /** Execute a batch context syscall inside an active child process when present. */
        contextOpLive: (tid: string, name: BatchContextSyscall, args: Record<string, unknown>) =>
            sessions.get(tid)?.runContextOp(name, args),
    }
}

/** Exposes dedicated kernel and reusable worker process management to the core engine. */
export type ProcessPool = ReturnType<typeof createProcessPool>
