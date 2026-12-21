import { check, runtimeError, uuid } from '../common.js'
import type { Args, Delivery, Limits } from '../contracts.js'
import type { Publish } from '../event/stream.js'
import type { ActionRunner, createDispatcher } from '../runtime/dispatch.js'
import type { CompactOptions, CompactResult } from '../schema/context.js'
import type { BatchContextSyscall } from '../syscall/names.js'
import type { createTaskCalls } from '../syscall/tasks.js'
import type { Registry, State } from '../task/registry.js'
import type { ManagedAgentProcess } from './child.js'
import type { AssignMessage, AuthoritySnapshot, ChildMessage } from './protocol.js'
import {
    applyDelta,
    assertKernelBudget,
    completeDetachedSyscall,
    drainActiveSyscall,
    drainMailbox,
    failedSyscallOutcome,
    isBlockingSyscall,
    isParkBlocked,
    replyAccept,
    replySubmit,
    replyTurnEnd,
    sendChildContextRequest,
    sendSyscallResult,
    sendTurnReady,
    settleCompactResult,
    type PendingCompact,
    type SyscallOutcome,
} from './sync.js'
import type { TurnGate } from './turn-gate.js'

/** Reports why a task's current execution session on a kernel or worker process ended. */
export type SessionOutcome =
    | { kind: 'completed' }
    | { kind: 'yielded' }
    | { kind: 'parked'; resume: Promise<void> }
    | { kind: 'failed'; error: Error }
    | { kind: 'cancelled' }

/** Runtime services injected into one manager-to-child execution bridge. */
export interface BridgeContext {
    reg: Registry
    limits: Limits
    publish: Publish
    turnGate: TurnGate
    sys: ReturnType<typeof createTaskCalls>
    actionRunner: ActionRunner
    dispatch: ReturnType<typeof createDispatcher>
    releaseLocks: (s: State) => void
    buildAuthority: (s: State) => AuthoritySnapshot
    buildAssign: (s: State, assignment: string, mailbox: Delivery[]) => AssignMessage
    shouldYield: (s: State) => boolean
    hasWaitingWorker: () => boolean
    isNonParkable?: (name: string, args: Args) => boolean
}

interface ActiveSyscall {
    req: string
    promise: Promise<SyscallOutcome>
    detached: boolean
    nonParkable: boolean
}

/**
 * Bind one task to a kernel or idle worker process, bridging turn admission,
 * permission-checked syscalls, cooperative worker parking and journal sync.
 */
export function runProcessSession(proc: ManagedAgentProcess, s: State, ctx: BridgeContext) {
    const assignment = uuid()
    const isWorker = Boolean(s.task.parent_tid)
    const compactWaiters = new Map<string, PendingCompact>()
    let settled = false
    let terminating = false
    let submitted = false
    let parkSent = false
    let awaitingTurnStart = false
    let turnsInSession = 0
    let releaseTurn: (() => void) | undefined
    let disarmDeadline: (() => void) | undefined
    let activeSyscall: ActiveSyscall | undefined
    let resolveFinished!: (outcome: SessionOutcome) => void
    const finished = new Promise<SessionOutcome>((resolve) => {
        resolveFinished = resolve
    })

    /** Release any active deadline timer and inference concurrency slot cleanly. */
    function releaseInferenceResources() {
        const disarm = disarmDeadline
        disarmDeadline = undefined
        disarm?.()
        const release = releaseTurn
        releaseTurn = undefined
        release?.()
    }

    /** Settle this process session exactly once and clean up listeners and timers. */
    function finish(outcome: SessionOutcome) {
        if (settled) {
            return
        }
        settled = true
        s.controller.signal.removeEventListener('abort', onAbort)
        releaseInferenceResources()
        compactWaiters.forEach((waiter) => waiter.reject(runtimeError('CANCELLED', 'Agent session ended')))
        compactWaiters.clear()
        resolveFinished(outcome)
    }

    /** Stop the child process and drain any non-parkable tool cleanup before settling the session. */
    function terminateSession(outcome: SessionOutcome) {
        if (terminating) {
            return
        }
        terminating = true
        releaseInferenceResources()
        const pending = drainActiveSyscall(s, activeSyscall, outcome.kind === 'cancelled')
        void Promise.all([proc.kill(), pending]).then(() => finish(outcome))
    }

    /** Terminate the child process on task cancellation and settle only after active tools drain. */
    function onAbort() {
        terminateSession({ kind: 'cancelled' })
    }

    /** Fail this session after a fatal child exit, timeout or protocol violation. */
    function failSession(error: Error) {
        terminateSession({ kind: 'failed', error })
    }

    /** Request cooperative parking if this worker is awaiting a parkable syscall or turn admission. */
    function requestPark() {
        if (
            settled ||
            !isWorker ||
            parkSent ||
            isParkBlocked(s, activeSyscall?.nonParkable) ||
            (!activeSyscall && !awaitingTurnStart)
        ) {
            return false
        }
        parkSent = true
        if (activeSyscall) {
            activeSyscall.detached = true
        }
        proc.send({ type: 'park', assignment })
        return true
    }

    /** Admit one inference turn with global/per-model gating, round limits and fresh authority. */
    async function handleTurnStart(turn: string) {
        releaseInferenceResources()
        awaitingTurnStart = true
        if (isWorker && turnsInSession > 0 && ctx.shouldYield(s)) {
            awaitingTurnStart = false
            proc.send({ type: 'turn_yield', assignment, turn })
            return
        }
        try {
            check(++s.task.rounds <= ctx.limits.rounds, 'Round limit exceeded', 'LIMIT')
            assertKernelBudget(ctx.reg, ctx.limits, s)
            const release = await ctx.turnGate.acquire(s)
            if (settled || parkSent) {
                release()
                return
            }
            s.controller.signal.throwIfAborted()
            assertKernelBudget(ctx.reg, ctx.limits, s)
            awaitingTurnStart = false
            turnsInSession++
            releaseTurn = release
            ctx.reg.transition(s, 'running')
            const mailbox = drainMailbox(ctx.publish, s)
            disarmDeadline = proc.armDeadline(() =>
                failSession(runtimeError('TIMEOUT', 'Agent deadline exceeded')),
            )
            sendTurnReady(proc, assignment, turn, s.task.rounds, ctx.buildAuthority(s), mailbox)
        } catch (error) {
            awaitingTurnStart = false
            if (!settled && !s.controller.signal.aborted) {
                failSession(error instanceof Error ? error : runtimeError('AGENT_FAILED', String(error)))
            }
        }
    }

    /** Account for model usage, sync appended messages and release the inference slot. */
    function handleTurnEnd(message: Extract<ChildMessage, { type: 'turn_end' }>) {
        releaseInferenceResources()
        replyTurnEnd(proc, s, assignment, ctx.reg, ctx.limits, message)
    }

    /** Send a settled non-detached syscall outcome back to the child's active agent loop. */
    function replySyscall(record: ActiveSyscall, req: string, outcome: SyscallOutcome) {
        if (settled || terminating || record.detached || s.controller.signal.aborted || proc.isStopped()) {
            return
        }
        if (activeSyscall === record) {
            activeSyscall = undefined
        }
        sendSyscallResult(proc, assignment, req, outcome, ctx.buildAuthority(s))
    }

    /** Execute a manager-enforced syscall and cooperatively park eligible blocking workers. */
    function handleSyscall(message: Extract<ChildMessage, { type: 'syscall' }>) {
        applyDelta(s, message.delta)
        const nonParkable = Boolean(ctx.isNonParkable?.(message.name, message.args))
        const promise = ctx.actionRunner.executeAction(s, message.call_id, message.name, message.args).then(
            ({ bounded, grants }): SyscallOutcome => ({ ok: true, result: bounded, grants }),
            (error) => failedSyscallOutcome(s, error),
        )
        const record: ActiveSyscall = { req: message.req, promise, detached: false, nonParkable }
        activeSyscall = record
        if (isWorker && !nonParkable && (isBlockingSyscall(message.name) || ctx.hasWaitingWorker())) {
            requestPark()
            return
        }
        void promise.then(
            (outcome) => replySyscall(record, message.req, outcome),
            () => undefined,
        )
    }

    /** Route each validated child IPC message to its corresponding runtime bridge handler. */
    function onMessage(message: ChildMessage) {
        if (settled) {
            return
        }
        if ('assignment' in message && message.assignment && message.assignment !== assignment) {
            return failSession(runtimeError('AGENT_PROTOCOL', 'Mismatched assignment reply'))
        }
        switch (message.type) {
            case 'turn_start':
                return void handleTurnStart(message.turn)
            case 'turn_end':
                return handleTurnEnd(message)
            case 'accept':
                return replyAccept(proc, s, assignment, ctx.sys, message)
            case 'syscall':
                return handleSyscall(message)
            case 'submit':
                submitted =
                    replySubmit(proc, s, assignment, ctx.reg, ctx.publish, ctx.releaseLocks, message) ||
                    submitted
                return
            case 'idle':
                applyDelta(s, message.delta)
                return finish({ kind: submitted ? 'completed' : 'yielded' })
            case 'parked': {
                applyDelta(s, message.delta)
                const resume = completeDetachedSyscall(
                    s,
                    activeSyscall?.promise,
                    message.pending,
                    ctx.dispatch,
                )
                activeSyscall = undefined
                return finish({ kind: 'parked', resume })
            }
            case 'compact_result':
                return settleCompactResult(s, compactWaiters, message)
            case 'failed':
                applyDelta(s, message.delta)
                return failSession(runtimeError(message.code, message.message ?? 'Agent decision failed'))
            default:
                return failSession(runtimeError('AGENT_PROTOCOL', 'Unexpected child message'))
        }
    }

    /** Request manual context compaction inside the child's live conversation state. */
    const runCompact = (options: CompactOptions) =>
        sendChildContextRequest<CompactResult>(compactWaiters, (req) =>
            proc.send({ type: 'compact', assignment, req, options }),
        )

    /** Execute a batch context syscall inside the child's live conversation state. */
    const runContextOp = (name: BatchContextSyscall, args: Record<string, unknown>) =>
        sendChildContextRequest<unknown>(compactWaiters, (req) =>
            proc.send({ type: 'context_op', assignment, req, name, args }),
        )

    /** Push updated ability permissions to the running child immediately after grant/revoke. */
    function pushAuthority() {
        if (!settled && !proc.isStopped()) {
            proc.send({ type: 'abilities_update', assignment, authority: ctx.buildAuthority(s) })
        }
    }

    s.controller.signal.addEventListener('abort', onAbort, { once: true })
    proc.setHandlers({ onMessage, onFailure: failSession })
    disarmDeadline = proc.armDeadline(() =>
        failSession(runtimeError('TIMEOUT', 'Agent startup deadline exceeded')),
    )
    proc.send(ctx.buildAssign(s, assignment, drainMailbox(ctx.publish, s)))

    return { assignment, finished, requestPark, pushAuthority, runCompact, runContextOp }
}

/** Handle to one active task session executing inside a kernel or worker process. */
export type ProcessSession = ReturnType<typeof runProcessSession>
