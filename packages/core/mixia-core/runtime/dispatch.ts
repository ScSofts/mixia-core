import { check, uuid } from '../common.js'
import type { Message, Args } from '../contracts.js'
import type { Action } from '../message/model.js'
import { parseCall } from '../syscall/registry.js'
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

/** Keep the requested name for feedback while routing ability steps through call. */
interface BatchStep {
    name: string
    action: string
    args: Args
}

interface BatchItem {
    index: number
    name: string
    call_id: string
    success: boolean
    result?: unknown
    error?: { code: string; message: string }
}

/** Route each action to task lifecycle operations or the injected syscall handler. */
export function createActionRunner(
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
        const args = parseCall(name, rawArgs, !!s.task.parent_tid)
        reg.transition(s, 'waiting')
        const raw = await (Object.hasOwn(sys.calls, name) ? sys.calls[name]!(s, args) : call(s, name, args))
        signal.throwIfAborted()
        const grants = s.resultGrants ?? []
        const value = raw ?? 'ok'
        const source = name === 'call' ? String(args.name) : name
        const bounded = isViewCall(name)
            ? value
            : limitToolResult(s.views, callId, source, grants, value, viewPolicy)
        return { bounded, grants }
    }

    /** Run one validated step inside a batch call and capture its per-step outcome or error. */
    async function runBatchStep(
        s: State,
        index: number,
        step: BatchStep,
        grants: Set<string>,
    ): Promise<BatchItem> {
        const callId = uuid()
        try {
            check(
                step.action !== 'batch' && step.action !== 'call-batch',
                'Nested batch calls are not allowed',
            )
            check(step.action !== 'context-read', 'context-read cannot run inside batch')
            const outcome = await invoke(s, callId, step.action, step.args)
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
        step: BatchStep,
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
    async function executeBatch(s: State, args: Args, abilities: boolean) {
        const parsed = batchSchema.parse(args)
        const stopOnError = parsed.stop_on_error ?? true
        const grants = new Set<string>()
        const results: BatchItem[] = []
        let halted = false
        for (const [index, step] of parsed.calls.entries()) {
            s.controller.signal.throwIfAborted()
            const request = abilities
                ? { name: step.name, action: 'call', args: step }
                : { name: step.name, action: step.name, args: step.args ?? {} }
            const item = await executeStep(s, index, request, grants, halted)
            results.push(item)
            halted = halted || (stopOnError && !item.success)
        }
        s.resultGrants = [...grants]
        return { results }
    }

    /** Execute one single or batched syscall and return its view-limited result and grants. */
    async function executeAction(s: State, callId: string, name: string, rawArgs: Args) {
        s.controller.signal.throwIfAborted()
        delete s.resultGrants
        const batch = name === 'batch' || name === 'call-batch'
        if (!batch) {
            const outcome = await invoke(s, callId, name, rawArgs)
            return { bounded: outcome.bounded, grants: outcome.grants }
        }
        const raw = await executeBatch(
            s,
            parseCall(name, rawArgs, !!s.task.parent_tid),
            name === 'call-batch',
        )
        const grants = s.resultGrants ?? []
        const bounded = limitToolResult(s.views, callId, name, grants, raw, viewPolicy)
        return { bounded, grants }
    }

    return { executeAction }
}

/** Exposes single-action execution for both embedded dispatch and process-owned agent loops. */
export type ActionRunner = ReturnType<typeof createActionRunner>

/** Route each action to task lifecycle operations or the injected syscall handler. */
export function createDispatcher(
    reg: Registry,
    sys: TaskCalls,
    call: Call,
    viewPolicy: ViewPolicy = viewDefaults,
) {
    const { executeAction } = createActionRunner(reg, sys, call, viewPolicy)

    /** Record one successful result or failure and signal whether execution can continue. */
    async function run(s: State, parent: Message, action: Action) {
        const { signal } = s.controller
        signal.throwIfAborted()
        delete s.resultGrants
        try {
            const { bounded, grants } = await executeAction(s, action.call_id, action.name, action.arguments)
            s.resultGrants = grants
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
