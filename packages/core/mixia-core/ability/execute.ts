import type { ExecutionContext, ToolContext } from '../contracts.js'
import { validate } from '../schema.js'
import { contains, supportsPreset, type Catalog } from './catalog.js'
import type { State } from '../task/state.js'
import type { Args, Limits } from '../contracts.js'
import { check, strings } from '../common.js'
import type { Publish } from '../event/stream.js'

/** Build the fallback execution context when a task runs outside a numbered worker pool. */
function defaultExecution(s: State): ExecutionContext {
    if (s.execution) {
        return s.execution
    }
    const role = s.task.parent_tid ? 'worker' : 'kernel'
    return { owner: { kind: 'kernel', tid: s.task.tid }, role }
}

/** Check whether a raw batch item targets a registered tool that forbids cooperative parking. */
function batchStepNonParkable(catalog: Catalog, item: unknown): boolean {
    if (!item || typeof item !== 'object') {
        return false
    }
    const step = item as { name?: unknown; args?: unknown }
    if (step.name === 'call') {
        return isNonParkableCall(catalog, 'call', (step.args as Args) ?? {})
    }
    return typeof step.name === 'string' && catalog.tools.get(step.name)?.parkable === false
}

/** Determine whether a syscall request invokes any non-parkable execution tool. */
export function isNonParkableCall(catalog: Catalog, name: string, args: Args): boolean {
    if (name === 'call') {
        return typeof args.name === 'string' && catalog.tools.get(args.name)?.parkable === false
    }
    if (name === 'call-batch' || name === 'batch') {
        return Array.isArray(args.calls) && args.calls.some((item) => batchStepNonParkable(catalog, item))
    }
    return false
}

/** Supplies history and context functions scoped to a single running operation. */
export type Services = (
    s: State,
    signal: AbortSignal,
    grants: string[],
) => Pick<ToolContext, 'context' | 'history'>

/** Build a runner that validates the preset, arguments and actual grants on each call. */
export function createToolRunner(catalog: Catalog, limits: Limits, publish: Publish, services: Services) {
    /** Enforce cancellation, revocation and the tool deadline until execution settles. */
    return async (s: State, name: string, args: Args) => {
        const tool = catalog.tools.get(name)
        check(tool, 'Unknown tool ' + name)
        check(supportsPreset(tool, s.task.preset), 'Tool unavailable to this preset', 'DENIED')
        const values = validate(tool.parameters, args, name)
        const abilities = strings(tool.requires(values))
        check(
            tool.grants.some((set) => contains(abilities, set)) && contains(s.task.abilities, abilities),
            'Missing permission for ' + name,
            'DENIED',
        )
        s.resultGrants = abilities
        const controller = new AbortController()
        s.operation = { controller, abilities }
        const signal = AbortSignal.any([
            controller.signal,
            s.controller.signal,
            AbortSignal.timeout(limits.toolMs),
        ])
        const tid = s.task.tid
        const nonParkable = tool.parkable === false
        if (nonParkable) {
            s.activeExecutions = (s.activeExecutions ?? 0) + 1
        }
        publish({ type: 'tool_started', tid, name })
        try {
            signal.throwIfAborted()
            const result = await tool.execute(values, {
                ...services(s, signal, abilities),
                task: structuredClone(s.task),
                signal,
                lockTimeout: limits.lockMs,
                execution: defaultExecution(s),
            })
            signal.throwIfAborted()
            publish({ type: 'tool_completed', tid, name })
            return result
        } catch (error) {
            publish({ type: 'tool_failed', tid, name })
            throw error
        } finally {
            if (nonParkable) {
                s.activeExecutions = Math.max(0, (s.activeExecutions ?? 1) - 1)
            }
            delete s.operation
        }
    }
}
