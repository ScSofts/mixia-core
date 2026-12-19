import { check, uuid } from '../common.js'
import type { Message, Args } from '../contracts.js'
import type { Action } from '../message/model.js'
import { parseCall } from '../model/protocol.js'
import type { Registry, State } from '../task/registry.js'
import type { createTaskCalls } from '../syscall/tasks.js'
import { isViewCall } from '../syscall/view.js'
import { limitToolResult } from '../context/view/limit.js'
import { viewDefaults, type ViewPolicy } from '../schema/context.js'
import { batchSchema } from '../schema/model.js'
import { failure, recordResult, recordError } from './feedback.js'

type TaskCalls = ReturnType<typeof createTaskCalls>

/** Routes validated model operations outside the built-in task syscalls. */
export type Call = (s: State, name: string, args: Args) => unknown

interface BatchItem {
    index: number
    name: string
    call_id: string
    success: boolean
    result?: unknown
    error?: { code: string; message: string }
}

/** Route each action to task lifecycle operations or the injected syscall handler. */
export function createDispatcher(
    reg: Registry,
    sys: TaskCalls,
    call: Call,
    viewPolicy: ViewPolicy = viewDefaults,
) {
    /** Execute one non-batch syscall or tool and apply view limiting under its call ID. */
    async function invoke(s: State, callId: string, name: string, rawArgs: Args) {
        const { signal } = s.controller
        signal.throwIfAborted()
        delete s.resultGrants
        const args = parseCall(name, rawArgs)
        reg.transition(s, 'waiting')
        const raw = await (Object.hasOwn(sys.calls, name) ? sys.calls[name]!(s, args) : call(s, name, args))
        signal.throwIfAborted()
        const grants = s.resultGrants ?? []
        const value = raw ?? 'ok'
        const bounded = isViewCall(name)
            ? value
            : limitToolResult(s.views, callId, name, grants, value, viewPolicy)
        return { bounded, grants }
    }

    /** Run one validated step inside a batch call and capture its per-step outcome or error. */
    async function runBatchStep(
        s: State,
        index: number,
        step: { name: string; args?: Args },
        grants: Set<string>,
    ): Promise<BatchItem> {
        const callId = uuid()
        try {
            check(step.name !== 'batch', 'Nested batch calls are not allowed')
            check(step.name !== 'context-read', 'context-read cannot run inside batch')
            const outcome = await invoke(s, callId, step.name, step.args ?? {})
            outcome.grants.forEach((grant) => grants.add(grant))
            return { index, name: step.name, call_id: callId, success: true, result: outcome.bounded }
        } catch (error) {
            s.controller.signal.throwIfAborted()
            ;(s.resultGrants ?? []).forEach((grant) => grants.add(grant))
            return { index, name: step.name, call_id: callId, success: false, error: failure(error) }
        }
    }

    /** Execute a batch step or record a skipped failure after an earlier halting error. */
    function executeStep(
        s: State,
        index: number,
        step: { name: string; args?: Args },
        grants: Set<string>,
        halted: boolean,
    ): Promise<BatchItem> {
        if (halted) {
            return Promise.resolve({
                index,
                name: step.name,
                call_id: uuid(),
                success: false,
                error: failure(new Error('Skipped after previous failure')),
            })
        }
        return runBatchStep(s, index, step, grants)
    }

    /** Execute an ordered batch of syscalls under one tool call and union required grants. */
    async function executeBatch(s: State, args: Args) {
        const parsed = batchSchema.parse(args)
        const stopOnError = parsed.stop_on_error ?? true
        const grants = new Set<string>()
        const results: BatchItem[] = []
        let halted = false
        for (const [index, step] of parsed.calls.entries()) {
            s.controller.signal.throwIfAborted()
            const item = await executeStep(s, index, step, grants, halted)
            results.push(item)
            halted = halted || (stopOnError && !item.success)
        }
        s.resultGrants = [...grants]
        return { results }
    }

    /** Record one successful result or failure and signal whether execution can continue. */
    async function run(s: State, parent: Message, action: Action) {
        const { signal } = s.controller
        const { name } = action
        signal.throwIfAborted()
        delete s.resultGrants
        try {
            const raw =
                name === 'batch'
                    ? await executeBatch(s, parseCall(name, action.arguments))
                    : (await invoke(s, action.call_id, name, action.arguments)).bounded
            const bounded =
                name === 'batch'
                    ? limitToolResult(s.views, action.call_id, name, s.resultGrants ?? [], raw, viewPolicy)
                    : raw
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
