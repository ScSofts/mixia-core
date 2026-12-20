import { check, isRuntimeError, runtimeError } from '../common.js'
import type { Deliverable, Message, Model, Response } from '../contracts.js'
import { modelMessage, type Action } from '../message/model.js'
import { responseSchema, validate } from '../schema.js'
import { parseCall } from '../syscall/registry.js'
import type { ChildChannel } from './channel.js'
import type { PendingCalls } from './protocol.js'
import { isLocalContextCall, type AgentState } from './state.js'

/** Summarizes how one process-owned agent loop exited its current task assignment. */
export type LoopOutcome =
    { outcome: 'completed' } | { outcome: 'yielded' } | { outcome: 'parked'; pending?: PendingCalls }

/** Choose an explicit deliverable or turn a kernel's closing text into a structured report. */
function resolveDeliverable(role: 'kernel' | 'worker', response: Response): Deliverable | undefined {
    if (response.deliverable) {
        return response.deliverable
    }
    if (role === 'worker' || !response.content) {
        return undefined
    }
    return { summary: response.content, artifacts: [], verification: [], remaining_issues: [] }
}

/** Execute one local context syscall against the child's own conversation and record the tool result. */
function runLocalCall(state: AgentState, parent: Message, action: Action) {
    const active = state.current()
    try {
        const parsed = parseCall(action.name, action.arguments, active.role === 'worker')
        const { result, grants } = state.runContextOp(action.name, parsed)
        state.appendToolResult(parent, action, grants, result)
        return true
    } catch (error) {
        state.appendToolError(parent, action, [], state.formatFailure(error))
        return false
    }
}

/** Execute one remote manager-enforced syscall, returning park if the worker yielded its slot. */
async function runRemoteCall(
    state: AgentState,
    channel: ChildChannel,
    parent: Message,
    action: Action,
    remaining: Action[],
): Promise<{ ok: boolean; parked?: PendingCalls }> {
    const active = state.current()
    const reply = await channel.syscall(
        active.assignment,
        action.call_id,
        action.name,
        action.arguments,
        state.takeDelta(),
    )
    if (reply.type === 'park') {
        return { ok: false, parked: { parent, action, remaining } }
    }
    if (reply.authority) {
        state.setAuthority(reply.authority)
    }
    if (!reply.ok) {
        state.appendToolError(
            parent,
            action,
            reply.grants ?? [],
            reply.error ?? { code: 'INVALID', message: 'Syscall failed' },
        )
        return { ok: false }
    }
    state.appendToolResult(parent, action, reply.grants ?? [], reply.result ?? 'ok')
    return { ok: true }
}

/** Run one call step in an ordered sequence, returning whether execution should continue. */
async function runOrderedCall(
    state: AgentState,
    channel: ChildChannel,
    parent: Message,
    action: Action,
    remaining: Action[],
    signal: AbortSignal,
): Promise<{ ok: boolean; parked?: PendingCalls }> {
    signal.throwIfAborted()
    if (isLocalContextCall(action.name)) {
        return { ok: runLocalCall(state, parent, action) }
    }
    return runRemoteCall(state, channel, parent, action, remaining)
}

/** Execute ordered calls from one model decision, skipping remaining calls after any error. */
async function executeCalls(
    state: AgentState,
    channel: ChildChannel,
    parent: Message,
    calls: Action[],
    signal: AbortSignal,
): Promise<{ parked?: PendingCalls }> {
    let index = 0
    let step: { ok: boolean; parked?: PendingCalls } = { ok: true }
    while (index < calls.length && step.ok) {
        const action = calls[index++]!
        step = await runOrderedCall(state, channel, parent, action, calls.slice(index), signal)
    }
    if (step.parked) {
        return { parked: step.parked }
    }
    calls.slice(index).forEach((skipped) => {
        state.appendToolError(parent, skipped, [], {
            code: 'INVALID',
            message: 'Skipped after previous failure',
        })
    })
    return {}
}

/** Forward child acceptance to the manager and record either confirmation or error feedback. */
async function handleAccept(state: AgentState, channel: ChildChannel, tids: readonly string[]) {
    const active = state.current()
    const reply = await channel.accept(active.assignment, [...tids])
    if (!reply.ok) {
        const error = reply.error ?? { code: 'INVALID', message: 'Accept failed' }
        state.appendFeedback({ code: error.code, error: error.message })
        return false
    }
    state.appendFeedback({ accepted: [...tids] })
    return true
}

/** Submit a completed deliverable to the manager, continuing if children remain or mail arrived. */
async function handleSubmit(
    state: AgentState,
    channel: ChildChannel,
    deliverable: Deliverable | undefined,
    hadAccept: boolean,
) {
    if (!deliverable && hadAccept) {
        return false
    }
    if (!deliverable) {
        state.appendFeedback({ code: 'INVALID', error: 'Submit a structured deliverable' })
        return false
    }
    const active = state.current()
    const reply = await channel.submit(active.assignment, deliverable, state.takeDelta())
    if (reply.accepted) {
        return true
    }
    if (reply.mailbox?.length) {
        state.appendMailbox(reply.mailbox)
        return false
    }
    const error = reply.error ?? { code: 'INVALID', message: 'Submission rejected' }
    state.appendFeedback({ code: error.code, error: error.message })
    return false
}

/** Run one model inference round and report usage and appended messages back to the manager. */
async function runInferenceTurn(
    state: AgentState,
    model: Model,
    channel: ChildChannel,
    turn: string,
    signal: AbortSignal,
) {
    const active = state.current()
    const input = state.buildInference()
    const startedAt = Date.now()
    const raw = await model({ ...input, signal })
    signal.throwIfAborted()
    const response = validate(responseSchema, raw, 'model response', 'PROVIDER')
    const { message, calls } = modelMessage(active.task.tid, active.model, response)
    active.conversation.append(message)
    channel.log('debug', active.role, 'Completed inference turn', {
        data: {
            round: active.task.rounds,
            model: active.model,
            duration_ms: Date.now() - startedAt,
            call_count: calls.length,
            tokens: response.usage?.tokens ?? 0,
        },
    })
    const ack = await channel.turnEnd(active.assignment, turn, response.usage, state.takeDelta())
    if (ack.error) {
        throw runtimeError(ack.error.code, ack.error.message)
    }
    return { response, message, calls }
}

/** Process one model decision: child review, ordered calls or deliverable submission. */
async function applyDecision(
    state: AgentState,
    channel: ChildChannel,
    response: Response,
    message: Message,
    calls: Action[],
    signal: AbortSignal,
): Promise<LoopOutcome | undefined> {
    const active = state.current()
    if (response.accept && !(await handleAccept(state, channel, response.accept))) {
        return undefined
    }
    if (calls.length) {
        const result = await executeCalls(state, channel, message, calls, signal)
        return result.parked ? { outcome: 'parked', pending: result.parked } : undefined
    }
    const deliverable = resolveDeliverable(active.role, response)
    const done = await handleSubmit(state, channel, deliverable, Boolean(response.accept?.length))
    return done ? { outcome: 'completed' } : undefined
}

/** Run a single iteration of the child agent loop, returning an outcome when the loop exits. */
async function runLoopStep(
    state: AgentState,
    model: Model,
    channel: ChildChannel,
    signal: AbortSignal,
): Promise<LoopOutcome | undefined> {
    const active = state.current()
    const gate = await channel.turnStart(active.assignment)
    if (gate.type === 'turn_yield') {
        return { outcome: 'yielded' }
    }
    if (gate.type === 'park') {
        return { outcome: 'parked' }
    }
    active.task.rounds = gate.rounds
    state.setAuthority(gate.authority)
    state.appendMailbox(gate.mailbox)
    const { response, message, calls } = await runInferenceTurn(state, model, channel, gate.turn, signal)
    return applyDecision(state, channel, response, message, calls, signal)
}

/**
 * Execute the private agent loop inside a kernel or worker child process.
 * Owns conversation assembly, compaction, model inference and local recall while
 * delegating permission-checked syscalls and turn admission to the manager.
 */
export async function runAgentLoop(
    state: AgentState,
    model: Model,
    channel: ChildChannel,
    signal: AbortSignal,
): Promise<LoopOutcome> {
    let settled: LoopOutcome | undefined
    while (!settled && !signal.aborted) {
        settled = await runLoopStep(state, model, channel, signal)
    }
    if (settled) {
        return settled
    }
    throw runtimeError('CANCELLED', 'Agent loop aborted')
}

/** Map an unexpected child loop failure to the small set of safe coded error categories. */
export function classifyLoopError(error: unknown): 'PROVIDER' | 'LIMIT' | 'AGENT_PROTOCOL' | 'AGENT_FAILED' {
    check(error !== undefined, 'Missing error')
    if (isRuntimeError(error) && ['PROVIDER', 'LIMIT', 'AGENT_PROTOCOL'].includes(error.code)) {
        return error.code as 'PROVIDER' | 'LIMIT' | 'AGENT_PROTOCOL'
    }
    return 'AGENT_FAILED'
}
