import { check, runtimeError, uuid } from '../common.js'
import type { Args, Delivery, Limits } from '../contracts.js'
import type { Publish } from '../event/stream.js'
import { failure, recordError, recordResult } from '../runtime/feedback.js'
import type { createDispatcher } from '../runtime/dispatch.js'
import type { CompactOptions, CompactResult } from '../schema/context.js'
import type { BatchContextSyscall } from '../syscall/names.js'
import type { createTaskCalls } from '../syscall/tasks.js'
import { terminal, type Registry, type State } from '../task/registry.js'
import { usage } from '../task/state.js'
import type { ManagedAgentProcess } from './child.js'
import type { AuthoritySnapshot, ChildMessage, ConversationDelta, PendingCalls } from './protocol.js'

/** Captures the settled outcome of one manager-executed syscall. */
export interface SyscallOutcome {
    ok: boolean
    result?: unknown
    grants: string[]
    error?: { code: string; message: string }
}

const blockingSyscalls = new Set(['wait', 'ability-require'])

/** Abort any active non-parkable tool and return the cleanup promise to await before settling. */
export function drainActiveSyscall(
    s: State,
    active: { promise: Promise<SyscallOutcome>; nonParkable: boolean } | undefined,
    cancelled: boolean,
): Promise<unknown> | undefined {
    if (!active) {
        return undefined
    }
    if (active.nonParkable) {
        s.operation?.controller.abort()
        return active.promise.catch(() => undefined)
    }
    return cancelled ? active.promise.catch(() => undefined) : undefined
}

/** Report whether a worker session is blocked from parking by a live non-parkable execution. */
export function isParkBlocked(s: State, nonParkable?: boolean): boolean {
    return Boolean(nonParkable) || (s.activeExecutions ?? 0) > 0
}

/** Report whether a syscall inherently suspends waiting on external or child events. */
export function isBlockingSyscall(name: string) {
    return blockingSyscalls.has(name)
}

/** Enforce cumulative token and cost ceilings across the entire kernel family. */
export function assertKernelBudget(reg: Registry, limits: Limits, s: State) {
    const { tokens, cost } = usage(reg.family(s.task.kernel_tid).map((item) => item.task))
    check(tokens < limits.tokens && cost < limits.cost, 'Kernel budget exhausted', 'LIMIT')
}

/** Drain unread mailbox deliveries and publish safe sender notifications without double-journaling. */
export function drainMailbox(publish: Publish, s: State): Delivery[] {
    const mailbox = s.inbox.splice(0)
    mailbox.forEach((msg) => {
        publish({
            type: 'message_received',
            tid: s.task.tid,
            target: msg.message.sender.type === 'agent' ? msg.message.sender.tid : 'runtime',
        })
    })
    return mailbox
}

/** Apply an incremental conversation delta from a child process to the durable runtime journal. */
export function applyDelta(s: State, delta?: ConversationDelta) {
    if (!delta) {
        return
    }
    delta.messages.forEach((message) => s.history.append(message))
    s.history.state.through = delta.through
    s.history.state.round = delta.round
    s.history.state.requested = delta.requested
    if (delta.instructions !== undefined) {
        s.saveInstructions?.(delta.instructions)
    }
}

/** Finish a detached syscall after a worker parked and dispatch any remaining ordered calls. */
export async function completeDetachedSyscall(
    s: State,
    syscallPromise: Promise<SyscallOutcome> | undefined,
    pending: PendingCalls | undefined,
    dispatch: ReturnType<typeof createDispatcher>,
) {
    if (!syscallPromise || !pending) {
        return
    }
    const outcome = await syscallPromise
    s.controller.signal.throwIfAborted()
    s.resultGrants = outcome.grants
    if (!outcome.ok) {
        const error = outcome.error ?? { code: 'INVALID', message: 'Syscall failed' }
        recordError(
            s,
            pending.parent,
            pending.action,
            Object.assign(new Error(error.message), { code: error.code }),
        )
        pending.remaining.forEach((skipped) =>
            recordError(s, pending.parent, skipped, new Error('Skipped after previous failure')),
        )
        return
    }
    recordResult(s, pending.parent, pending.action, outcome.result ?? 'ok')
    if (pending.remaining.length) {
        await dispatch(s, pending.parent, pending.remaining)
    }
}

/** Normalize an error thrown during manager-side syscall execution into a SyscallOutcome. */
export function failedSyscallOutcome(s: State, error: unknown): SyscallOutcome {
    s.controller.signal.throwIfAborted()
    return { ok: false, grants: s.resultGrants ?? [], error: failure(error) }
}

/** Extract a safe coded error pair from any runtime exception for IPC replies. */
export function ipcError(error: unknown) {
    const code = (error as { code?: string })?.code ?? 'INVALID'
    const message = error instanceof Error ? error.message : String(error)
    return { code, message }
}

/** Pending resolver pair for one manager-initiated context compaction or recall request. */
export interface PendingCompact {
    resolve: (value: { result: unknown; through?: number }) => void
    reject: (error: Error) => void
}

/** Execute runtime child acceptance and send the structured reply to the child process. */
export function replyAccept(
    proc: ManagedAgentProcess,
    s: State,
    assignment: string,
    sys: ReturnType<typeof createTaskCalls>,
    message: Extract<ChildMessage, { type: 'accept' }>,
) {
    try {
        sys.accept(s, message.tids)
        proc.send({ type: 'accept_result', assignment, req: message.req, ok: true })
    } catch (error) {
        proc.send({ type: 'accept_result', assignment, req: message.req, ok: false, error: ipcError(error) })
    }
}

/** Validate child completion and unread mail before transitioning to submitted or accepted. */
export function replySubmit(
    proc: ManagedAgentProcess,
    s: State,
    assignment: string,
    reg: Registry,
    publish: Publish,
    releaseLocks: (state: State) => void,
    message: Extract<ChildMessage, { type: 'submit' }>,
): boolean {
    applyDelta(s, message.delta)
    if (!reg.children(s).every(terminal)) {
        const error = { code: 'INVALID', message: 'Resolve all children before completion' }
        proc.send({ type: 'submit_result', assignment, req: message.req, accepted: false, error })
        return false
    }
    if (s.inbox.length) {
        const mailbox = drainMailbox(publish, s)
        proc.send({ type: 'submit_result', assignment, req: message.req, accepted: false, mailbox })
        return false
    }
    releaseLocks(s)
    s.task.deliverable = message.deliverable
    reg.transition(s, s.task.parent_tid ? 'submitted' : 'accepted')
    proc.send({ type: 'submit_result', assignment, req: message.req, accepted: true })
    return true
}

/** Settle a manager-initiated compact or batch context request from the child reply. */
export function settleCompactResult(
    s: State,
    waiters: Map<string, PendingCompact>,
    message: Extract<ChildMessage, { type: 'compact_result' }>,
) {
    const waiter = waiters.get(message.req)
    if (!waiter) {
        return
    }
    waiters.delete(message.req)
    if (!message.ok) {
        const error = message.error ?? { code: 'INVALID', message: 'Context operation failed' }
        waiter.reject(runtimeError(error.code, error.message))
        return
    }
    if (message.through !== undefined) {
        s.history.state.through = message.through
    }
    waiter.resolve({ result: message.result, through: message.through })
}

/** Account for model usage, sync deltas and send turn_ack (or a budget error) back to the child. */
export function replyTurnEnd(
    proc: ManagedAgentProcess,
    s: State,
    assignment: string,
    reg: Registry,
    limits: Limits,
    message: Extract<ChildMessage, { type: 'turn_end' }>,
) {
    s.task.tokens += message.usage?.tokens ?? 0
    s.task.cost += message.usage?.cost ?? 0
    applyDelta(s, message.delta)
    try {
        assertKernelBudget(reg, limits, s)
        proc.send({ type: 'turn_ack', assignment, turn: message.turn })
    } catch (error) {
        proc.send({
            type: 'turn_ack',
            assignment,
            turn: message.turn,
            error: {
                code: 'LIMIT',
                message: error instanceof Error ? error.message : 'Kernel budget exhausted',
            },
        })
    }
}

/** Send a turn_ready admission frame carrying fresh rounds, authority and mailbox deliveries. */
export function sendTurnReady(
    proc: ManagedAgentProcess,
    assignment: string,
    turn: string,
    rounds: number,
    authority: AuthoritySnapshot,
    mailbox: Delivery[],
) {
    proc.send({ type: 'turn_ready', assignment, turn, rounds, authority, mailbox })
}

/** Send a settled syscall result frame back to the child process with fresh authority. */
export function sendSyscallResult(
    proc: ManagedAgentProcess,
    assignment: string,
    req: string,
    outcome: SyscallOutcome,
    authority: AuthoritySnapshot,
) {
    proc.send({
        type: 'syscall_result',
        assignment,
        req,
        ok: outcome.ok,
        ...(outcome.ok ? { result: outcome.result } : { error: outcome.error }),
        grants: outcome.grants,
        authority,
    })
}

/** Send one manager-initiated context operation to the child and await its validated result. */
export function sendChildContextRequest<T>(
    waiters: Map<string, PendingCompact>,
    sendRequest: (req: string) => void,
): Promise<T> {
    const req = uuid()
    return new Promise<T>((resolve, reject) => {
        waiters.set(req, {
            /** Forward the validated context result back to the caller. */
            resolve: ({ result }) => resolve(result as T),
            reject,
        })
        sendRequest(req)
    })
}

/** Build correlated manager-to-child control requests for compaction, context ops and model switches. */
export function createSessionControls(
    proc: ManagedAgentProcess,
    assignment: string,
    waiters: Map<string, PendingCompact>,
) {
    return {
        /** Request manual context compaction inside the child's live conversation state. */
        runCompact: (options: CompactOptions) =>
            sendChildContextRequest<CompactResult>(waiters, (req) =>
                proc.send({ type: 'compact', assignment, req, options }),
            ),
        /** Execute a batch context syscall inside the child's live conversation state. */
        runContextOp: (name: BatchContextSyscall, args: Record<string, unknown>) =>
            sendChildContextRequest<unknown>(waiters, (req) =>
                proc.send({ type: 'context_op', assignment, req, name, args }),
            ),
        /** Switch a running child's model or effort, compacting first when the model changes. */
        runModelSwitch: (model: string, generation: Args, compact: boolean) =>
            sendChildContextRequest<{ compacted: boolean; compaction?: CompactResult }>(waiters, (req) =>
                proc.send({ type: 'model_switch', assignment, req, model, generation, compact }),
            ),
    }
}
