import type { Message, Args } from '../contracts.js'
import type { Action } from '../message/model.js'
import { parseCall } from '../model/protocol.js'
import type { Registry, State } from '../task/registry.js'
import type { createTaskCalls } from '../syscall/tasks.js'
import { isViewCall } from '../syscall/view.js'
import { limitToolResult } from '../context/view/limit.js'
import { viewDefaults, type ViewPolicy } from '../schema/context.js'
import { recordResult, recordError } from './feedback.js'

type TaskCalls = ReturnType<typeof createTaskCalls>

/** Routes validated model operations outside the built-in task syscalls. */
export type Call = (s: State, name: string, args: Args) => unknown

/** Route each action to task lifecycle operations or the injected syscall handler. */
export function createDispatcher(
    reg: Registry,
    sys: TaskCalls,
    call: Call,
    viewPolicy: ViewPolicy = viewDefaults,
) {
    /** Record one successful result or failure and signal whether execution can continue. */
    async function run(s: State, parent: Message, action: Action) {
        const { signal } = s.controller
        const { name } = action
        signal.throwIfAborted()
        delete s.resultGrants
        try {
            const args = parseCall(name, action.arguments)
            reg.transition(s, 'waiting')
            const raw = await (Object.hasOwn(sys.calls, name)
                ? sys.calls[name]!(s, args)
                : call(s, name, args))
            signal.throwIfAborted()
            const value = raw ?? 'ok'
            const bounded = isViewCall(name)
                ? value
                : limitToolResult(s.views, action.call_id, name, s.resultGrants ?? [], value, viewPolicy)
            recordResult(s, parent, action, bounded)
        } catch (error) {
            signal.throwIfAborted()
            recordError(s, parent, action, error)
            return false
        }
        return true
    }

    /** Execute calls in order and pair skipped calls with explicit failure results. */
    return async function dispatch(s: State, message: Message, calls: Action[]) {
        let index = 0
        while (index < calls.length && (await run(s, message, calls[index++]!))) {
            s.controller.signal.throwIfAborted()
        }
        calls
            .slice(index)
            .forEach((action) => recordError(s, message, action, new Error('Skipped after previous failure')))
    }
}
