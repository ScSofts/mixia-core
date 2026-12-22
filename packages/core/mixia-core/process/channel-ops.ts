import type { ChildMessage, HostMessage } from './protocol.js'
import type { AgentState } from './state.js'

type AsyncControlMessage = Extract<
    HostMessage,
    { type: 'abilities_update' | 'compact' | 'context_op' | 'model_switch' }
>

/** Send a uniform compact_result error frame when an async manager request targets an inactive assignment. */
function sendInactive(send: (message: ChildMessage) => void, assignment: string, req: string) {
    send({
        type: 'compact_result',
        assignment,
        req,
        ok: false,
        error: { code: 'NOT_FOUND', message: 'Inactive assignment' },
    })
}

/** Execute a context compaction, context recall or live model switch against active child state. */
function runStateRequest(
    message: Extract<AsyncControlMessage, { type: 'compact' | 'context_op' | 'model_switch' }>,
    state: AgentState,
    send: (message: ChildMessage) => void,
) {
    const active = state.get()
    if (!active || active.assignment !== message.assignment) {
        return sendInactive(send, message.assignment, message.req)
    }
    try {
        const result =
            message.type === 'model_switch'
                ? state.switchModel(message.model, message.generation, message.compact)
                : state.runContextOp(
                      message.type === 'compact' ? 'context-compact' : message.name,
                      message.type === 'compact' ? message.options : message.args,
                  ).result
        send({
            type: 'compact_result',
            assignment: message.assignment,
            req: message.req,
            ok: true,
            result,
            through: active.conversation.state.through,
        })
    } catch (error) {
        send({
            type: 'compact_result',
            assignment: message.assignment,
            req: message.req,
            ok: false,
            error: state.formatFailure(error),
        })
    }
}

/** Apply an authority snapshot when the child currently holds the matching assignment. */
function applyAuthority(
    message: Extract<AsyncControlMessage, { type: 'abilities_update' }>,
    state: AgentState | undefined,
) {
    const active = state?.get()
    if (active && active.assignment === message.assignment) {
        state!.setAuthority(message.authority)
    }
}

/** Apply an asynchronous manager push (authority update, compaction, context op or model switch). */
export function handleAsyncControl(
    message: AsyncControlMessage,
    state: AgentState | undefined,
    send: (message: ChildMessage) => void,
) {
    if (message.type === 'abilities_update') {
        return applyAuthority(message, state)
    }
    if (!state) {
        return sendInactive(send, message.assignment, message.req)
    }
    runStateRequest(message, state, send)
}
