import type { AgentRole, Model } from '../contracts.js'
import { check, errorText } from '../common.js'
import { createChildChannel } from './channel.js'
import { classifyLoopError, runAgentLoop } from './loop.js'
import type { AssignMessage, InitMessage } from './protocol.js'
import { createAgentState, type AgentState } from './state.js'

/** Builds one provider model function from validated serializable provider settings. */
export type ModelFactory = (settings: unknown, role: AgentRole) => Model

/**
 * Bootstrap one isolated agent process bound to a fixed role ('kernel' or 'worker').
 * Kernels serve exactly one assignment for their lifetime. Workers are reusable across
 * tasks, replacing context and ability permissions on each new assignment while idle.
 */
export function serveRole(role: AgentRole, createModel: ModelFactory, reusable: boolean) {
    check(process.send, 'Agent IPC is unavailable')
    const controller = new AbortController()
    let model: Model | undefined
    let state: AgentState | undefined
    let busy = false
    let used = false

    /** Terminate orphaned or protocol-broken processes immediately. */
    function stop(code = 1) {
        controller.abort()
        process.exit(code)
    }

    const channel = createChildChannel(
        (payload) => process.send!(payload),
        stop,
        () => state,
    )

    /** Initialize the trusted model adapter and static catalog once on process startup. */
    function initialize(message: InitMessage) {
        check(!model && message.role === role, 'Invalid agent initialization', 'AGENT_PROTOCOL')
        model = createModel(message.settings, role)
        state = createAgentState(message)
        channel.send({ type: 'ready', role })
    }

    /** Run one task assignment loop and clear all private state before returning to idle. */
    async function runAssignment(assign: AssignMessage) {
        check(model && state && assign.role === role, 'Invalid assignment', 'AGENT_PROTOCOL')
        check(reusable || !used, 'Kernel process cannot be reassigned', 'AGENT_PROTOCOL')
        used = true
        busy = true
        state.replace(assign)
        try {
            const outcome = await runAgentLoop(state, model, channel, controller.signal)
            const delta = state.takeDelta()
            state.clear()
            busy = false
            if (outcome.outcome === 'parked') {
                channel.send({
                    type: 'parked',
                    assignment: assign.assignment,
                    delta,
                    ...(outcome.pending ? { pending: outcome.pending } : {}),
                })
                return
            }
            channel.send({ type: 'idle', assignment: assign.assignment, delta })
        } catch (error) {
            const delta = state.get() ? state.takeDelta() : undefined
            state.clear()
            busy = false
            if (controller.signal.aborted) {
                return
            }
            channel.send({
                type: 'failed',
                assignment: assign.assignment,
                code: classifyLoopError(error),
                message: errorText(error),
                ...(delta ? { delta } : {}),
            })
        }
    }

    /** Route incoming manager frames to init, assign, or active loop control. */
    function receive(raw: unknown) {
        try {
            const message = channel.parse(raw)
            if (channel.handleControl(message)) {
                return
            }
            if (message.type === 'init') {
                initialize(message)
                return
            }
            if (message.type === 'assign') {
                check(!busy, 'Overlapping assignment on busy process', 'AGENT_PROTOCOL')
                void runAssignment(message).catch(() => stop(1))
                return
            }
            stop(1)
        } catch (error) {
            if (!model) {
                try {
                    channel.send({
                        type: 'failed',
                        code: classifyLoopError(error),
                        message: errorText(error),
                    })
                } catch {
                    // Fall through to hard exit when IPC is already broken.
                }
            }
            stop(1)
        }
    }

    process.once('disconnect', () => stop(1))
    process.on('message', receive)
}
