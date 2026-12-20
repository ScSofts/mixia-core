import { check, runtimeError, uuid } from '../common.js'
import { redactLogData, redactLogText, type LogLevel } from '../contracts/log.js'
import {
    decode,
    encode,
    hostMessageSchema,
    type ChildMessage,
    type ConversationDelta,
    type HostMessage,
} from './protocol.js'
import type { AgentState } from './state.js'

/** Outcome of a child-to-manager turn admission request. */
export type TurnWaitOutcome =
    | Extract<HostMessage, { type: 'turn_ready' }>
    | Extract<HostMessage, { type: 'turn_yield' }>
    | { type: 'park' }

/** Outcome of a child-to-manager syscall request, including cooperative worker parking. */
export type SyscallWaitOutcome = Extract<HostMessage, { type: 'syscall_result' }> | { type: 'park' }

interface Waiter {
    expected: readonly HostMessage['type'][]
    key: string
    resolve: (message: HostMessage) => void
    reject: (error: Error) => void
}

/** Match an inbound reply against the single outstanding request correlation ID. */
function correlationOf(message: HostMessage): string | undefined {
    if (message.type === 'turn_ready' || message.type === 'turn_yield' || message.type === 'turn_ack') {
        return message.turn
    }
    if (
        message.type === 'accept_result' ||
        message.type === 'syscall_result' ||
        message.type === 'submit_result'
    ) {
        return message.req
    }
    if (message.type === 'park') {
        return 'park'
    }
    return undefined
}

/**
 * Provide typed request/response IPC for one kernel or worker child process.
 * Handles asynchronous manager pushes (ability updates, compaction, context ops, shutdown)
 * while preserving strict single-request ordering for the child's agent loop.
 */
export function createChildChannel(
    sendRaw: (payload: string) => void,
    stop: (code?: number) => void,
    getState: () => AgentState | undefined,
) {
    let waiter: Waiter | undefined

    /** Encode and transmit one validated child message over Node IPC. */
    function send(message: ChildMessage) {
        sendRaw(encode(message))
    }

    /** Reject any outstanding waiter when tearing down the process. */
    function rejectWaiter(error: Error) {
        const entry = waiter
        waiter = undefined
        entry?.reject(error)
    }

    /** Send a child message and await one correlated reply (or cooperative worker park). */
    function request<T extends HostMessage>(
        message: ChildMessage,
        expected: readonly T['type'][],
        key: string,
    ): Promise<T> {
        check(!waiter, 'Overlapping child IPC request', 'AGENT_PROTOCOL')
        return new Promise<T>((resolve, reject) => {
            waiter = {
                expected,
                key,
                resolve: resolve as (msg: HostMessage) => void,
                reject,
            }
            send(message)
        })
    }

    /** Handle manager-initiated context compaction or batch context recall against live state. */
    function handleContextRequest(
        message: Extract<HostMessage, { type: 'compact' | 'context_op' }>,
        state: AgentState,
    ) {
        const active = state.get()
        if (!active || active.assignment !== message.assignment) {
            return send({
                type: 'compact_result',
                assignment: message.assignment,
                req: message.req,
                ok: false,
                error: { code: 'NOT_FOUND', message: 'Inactive assignment' },
            })
        }
        try {
            const name = message.type === 'compact' ? 'context-compact' : message.name
            const args = message.type === 'compact' ? message.options : message.args
            const outcome = state.runContextOp(name, args)
            send({
                type: 'compact_result',
                assignment: message.assignment,
                req: message.req,
                ok: true,
                result: outcome.result,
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

    /** Apply an asynchronous authority push only when it targets the active assignment. */
    function handleAbilitiesUpdate(
        message: Extract<HostMessage, { type: 'abilities_update' }>,
        state?: AgentState,
    ) {
        const active = state?.get()
        if (active && active.assignment === message.assignment) {
            state!.setAuthority(message.authority)
        }
    }

    /** Dispatch a validated manager message to live state pushes or the waiting agent loop. */
    function handleControl(message: HostMessage): boolean {
        const state = getState()
        if (message.type === 'shutdown') {
            rejectWaiter(runtimeError('CANCELLED', 'Agent shutting down'))
            stop(0)
            return true
        }
        if (message.type === 'abilities_update') {
            handleAbilitiesUpdate(message, state)
            return true
        }
        if (message.type === 'compact' || message.type === 'context_op') {
            check(state, 'Context request before init', 'AGENT_PROTOCOL')
            handleContextRequest(message, state)
            return true
        }
        if (!waiter) {
            return false
        }
        const entry = waiter
        const correlation = correlationOf(message)
        const active = state?.get()
        const isPark = message.type === 'park' && entry.expected.includes('park')
        const matchesKey = correlation === entry.key && entry.expected.includes(message.type)
        const matchesAssignment =
            !active || !('assignment' in message) || message.assignment === active.assignment
        check(matchesAssignment && (isPark || matchesKey), 'Unexpected manager reply', 'AGENT_PROTOCOL')
        waiter = undefined
        entry.resolve(message)
        return true
    }

    /** Decode and validate one raw IPC frame from the manager. */
    function parse(raw: unknown): HostMessage {
        return hostMessageSchema.parse(decode(raw))
    }

    /** Emit one redacted structured operational log frame to the parent manager process. */
    function log(
        level: LogLevel,
        source: string,
        message: string,
        extra?: {
            assignment?: string
            tid?: string
            kernel_tid?: string
            code?: string
            data?: Record<string, unknown>
        },
    ) {
        const active = getState()?.get()
        try {
            send({
                type: 'log',
                level,
                source,
                message: redactLogText(message),
                ...((extra?.assignment ?? active?.assignment)
                    ? { assignment: extra?.assignment ?? active?.assignment }
                    : {}),
                ...((extra?.tid ?? active?.task.tid) ? { tid: extra?.tid ?? active?.task.tid } : {}),
                ...((extra?.kernel_tid ?? active?.task.kernel_tid)
                    ? { kernel_tid: extra?.kernel_tid ?? active?.task.kernel_tid }
                    : {}),
                ...(extra?.code ? { code: extra.code } : {}),
                ...(extra?.data ? { data: redactLogData(extra.data) } : {}),
            })
        } catch {
            // Never let log serialization or a closing IPC pipe break agent execution.
        }
    }

    return {
        send,
        log,
        parse,
        handleControl,
        rejectWaiter,
        /** Request inference turn admission and fresh authority/mailbox from the manager. */
        turnStart: (assignment: string): Promise<TurnWaitOutcome> => {
            const turn = uuid()
            return request(
                { type: 'turn_start', assignment, turn },
                ['turn_ready', 'turn_yield', 'park'],
                turn,
            ) as Promise<TurnWaitOutcome>
        },
        /** Report inference completion, token usage and newly appended conversation records. */
        turnEnd: (
            assignment: string,
            turn: string,
            usage: { tokens: number; cost?: number } | undefined,
            delta: ConversationDelta,
        ) =>
            request<Extract<HostMessage, { type: 'turn_ack' }>>(
                { type: 'turn_end', assignment, turn, ...(usage ? { usage } : {}), delta },
                ['turn_ack'],
                turn,
            ),
        /** Request runtime acceptance of submitted direct children. */
        accept: (assignment: string, tids: string[]) => {
            const req = uuid()
            return request<Extract<HostMessage, { type: 'accept_result' }>>(
                { type: 'accept', assignment, req, tids },
                ['accept_result'],
                req,
            )
        },
        /** Request runtime-enforced execution of one non-context syscall. */
        syscall: (
            assignment: string,
            callId: string,
            name: string,
            args: Record<string, unknown>,
            delta: ConversationDelta,
        ): Promise<SyscallWaitOutcome> => {
            const req = uuid()
            return request(
                { type: 'syscall', assignment, req, call_id: callId, name, args, delta },
                ['syscall_result', 'park'],
                req,
            ) as Promise<SyscallWaitOutcome>
        },
        /** Submit the task's deliverable and final conversation delta to the manager. */
        submit: (
            assignment: string,
            deliverable: {
                summary: string
                artifacts: readonly string[]
                verification: readonly string[]
                remaining_issues: readonly string[]
            },
            delta: ConversationDelta,
        ) => {
            const req = uuid()
            const normalized = {
                summary: deliverable.summary,
                artifacts: [...deliverable.artifacts],
                verification: [...deliverable.verification],
                remaining_issues: [...deliverable.remaining_issues],
            }
            return request<Extract<HostMessage, { type: 'submit_result' }>>(
                { type: 'submit', assignment, req, deliverable: normalized, delta },
                ['submit_result'],
                req,
            )
        },
    }
}

/** Exposes typed child-to-manager IPC operations to the in-process agent loop. */
export type ChildChannel = ReturnType<typeof createChildChannel>
