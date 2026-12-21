import { check } from '../common.js'
import type {
    AgentRole,
    Args,
    ExecutionLifecycleHooks,
    Limits,
    LogSink,
    ProcessAgentsConfig,
    ProcessInventory,
    SlotReleaseReason,
    WorkerPoolStatus,
} from '../contracts.js'
import type { CompactOptions } from '../schema/context.js'
import type { BatchContextSyscall } from '../syscall/names.js'
import type { State } from '../task/state.js'
import { runProcessSession, type BridgeContext, type ProcessSession } from './bridge.js'
import { spawnAgentProcess, type ManagedAgentProcess } from './child.js'
import { runKernelProcess, type KernelRecord } from './kernel-run.js'
import { logProcessSpawn } from './log-pipe.js'
import type { InitMessage } from './protocol.js'
import {
    awaitReady,
    buildExecutionContext,
    cleanupSlotEnvironment,
    countBusySlots,
    createWorkerQueue,
    excessIdleSlots,
    nextSlotIndex,
    projectInventory,
    releaseReasonForOutcome,
    selectIdleSlot,
} from './queue.js'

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
    execution?: ExecutionLifecycleHooks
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
        return { maximum, allocated: live.length, busy: countBusySlots(live) }
    }

    /** Report live managed kernel processes, worker slots and pool capacity for daemon inspection. */
    function processes(): ProcessInventory {
        return projectInventory(kernels.values(), liveSlots(), status(), deps.execution?.describeOwner)
    }

    /** Close one worker process and its slot container cleanly before reclaiming the slot. */
    function retireSlot(
        slot: WorkerSlot,
        force = false,
        reason: SlotReleaseReason = 'retired',
        cleaned = false,
    ) {
        if (slot.closing) {
            return slot.closing
        }
        clearTimeout(slot.timer)
        slot.busy = undefined
        const closeProc = force ? slot.proc.kill() : slot.proc.gracefulClose()
        const closeEnv = cleaned
            ? Promise.resolve(true)
            : cleanupSlotEnvironment(deps.execution, slot.slot, reason)
        slot.closing = Promise.all([closeProc, closeEnv])
            .then(() => undefined)
            .finally(() => {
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
        excessIdleSlots(liveSlots(), maximum).forEach((slot) => void retireSlot(slot, false))
    }

    /** Pick an existing idle warm worker process or fork a fresh one within capacity. */
    function claimSlot(state: State): WorkerSlot | undefined {
        const live = liveSlots()
        if (countBusySlots(live) >= maximum) {
            return undefined
        }
        const idle = selectIdleSlot(live)
        if (idle) {
            clearTimeout(idle.timer)
            idle.busy = { state }
            return idle
        }
        if (workers.size >= maximum) {
            return undefined
        }
        const index = nextSlotIndex(workers)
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

    /** Return a worker process to the idle pool after host slot cleanup (or retire on failure). */
    async function releaseSlot(slot: WorkerSlot, discard: boolean, reason: SlotReleaseReason) {
        const cleaned = await cleanupSlotEnvironment(deps.execution, slot.slot, reason)
        if (discard || !cleaned || slot.proc.isStopped()) {
            await retireSlot(slot, true, reason, true)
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
        shouldYield: (s) => countBusySlots(liveSlots()) > maximum || queue.hasOtherFamily(s.task.kernel_tid),
        /** Report whether any worker tasks are queued waiting for a reusable worker slot. */
        hasWaitingWorker: queue.hasWaiting,
    }

    /** Run one worker assignment segment and return true once the worker finishes or cancels. */
    async function runWorkerStep(s: State): Promise<boolean> {
        const slot = await queue.enqueue(s, drainQueue)
        try {
            await awaitReady(slot.proc, s.controller.signal)
        } catch (error) {
            await releaseSlot(slot, true, 'failed')
            throw error
        }
        const session = runProcessSession(slot.proc, s, bridgeContext)
        s.execution = buildExecutionContext(s, session.assignment, slot.slot)
        slot.busy = { state: s, session }
        sessions.set(s.task.tid, session)
        const outcome = await session.finished
        sessions.delete(s.task.tid)
        const discard = outcome.kind === 'failed' || outcome.kind === 'cancelled'
        await releaseSlot(slot, discard, releaseReasonForOutcome(outcome.kind))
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
    const runKernel = (s: State) =>
        runKernelProcess(s, {
            config: deps.config,
            init: initMessage('kernel'),
            bridge: bridgeContext,
            kernels,
            sessions,
            execution: deps.execution,
            onLog: deps.onLog,
        })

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
        /** Switch model or reasoning effort inside an active child process when present. */
        switchModelLive: (tid: string, model: string, generation: Args, compact: boolean) =>
            sessions.get(tid)?.runModelSwitch(model, generation, compact),
    }
}

/** Exposes dedicated kernel and reusable worker process management to the core engine. */
export type ProcessPool = ReturnType<typeof createProcessPool>
