import type { ToolContext } from '../contracts/tools.js'
import { validate } from '../schema.js'
import { contains, supportsPreset, type Catalog } from './catalog.js'
import type { State } from '../task/state.js'
import type { Args, Limits } from '../contracts.js'
import { check, strings } from '../common.js'
import type { Publish } from '../event/stream.js'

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
        publish({ type: 'tool_started', tid, name })
        try {
            signal.throwIfAborted()
            const result = await tool.execute(values, {
                ...services(s, signal, abilities),
                task: structuredClone(s.task),
                signal,
                lockTimeout: limits.lockMs,
            })
            signal.throwIfAborted()
            publish({ type: 'tool_completed', tid, name })
            return result
        } catch (error) {
            publish({ type: 'tool_failed', tid, name })
            throw error
        } finally {
            delete s.operation
        }
    }
}
