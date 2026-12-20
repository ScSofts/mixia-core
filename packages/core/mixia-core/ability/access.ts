import { batchStepSchema } from '../schema/model.js'
import type { Catalog } from './catalog.js'
import type { Dependencies } from '../scheduler/dependencies.js'
import type { Registry, State } from '../task/registry.js'
import type { Args, Limits } from '../contracts.js'
import { string, strings } from '../common.js'
import type { Publish } from '../event/stream.js'
import { createGrants, type Compatible } from './grants.js'
import { createRequests } from './requests.js'
import { createToolRunner, type Services } from './execute.js'

/** Bind delegation, permission decisions and authorized tool execution to one registry. */
export function createAccess(
    reg: Registry,
    catalog: Catalog,
    limits: Limits,
    publish: Publish,
    compatible: Compatible,
    services: Services,
    dependencies: Dependencies,
) {
    const grants = createGrants(reg, catalog, publish, compatible)
    const { delegate, change } = grants
    const { request, decide, fulfill, requests } = createRequests(reg, catalog, publish, grants, dependencies)
    const run = createToolRunner(catalog, limits, publish, services)

    /** Restrict grant changes to direct children and resolve newly satisfied requests. */
    function modify(s: State, args: Args, grant: boolean) {
        const child = reg.child(s, string(args.tid))
        const ids = strings(args.abilities)
        if (grant) {
            delegate(s, child.task.preset, ids)
        }
        change(child, ids, grant)
        if (grant) {
            fulfill(child)
        }
    }

    /** Handle ability syscalls or delegate a validated extension call to the tool runner. */
    function call(s: State, name: string, args: Args) {
        switch (name) {
            case 'ability-list':
                return (args.tid ? reg.child(s, string(args.tid)) : s).task.abilities.slice()
            case 'ability-require':
                return request(s, strings(args.abilities), string(args.reason))
            case 'ability-append':
                return modify(s, args, true)
            case 'ability-revoke':
                return modify(s, args, false)
            case 'ability-decide':
                return decide(string(args.id), args.approve, s)
            case 'call': {
                const step = batchStepSchema.parse(args)
                return run(s, step.name, step.args ?? {})
            }
            default:
                throw new Error('Unhandled syscall ' + name)
        }
    }
    return { delegate, change, decide, requests, call }
}

/** Provides the task-specific permission controls used by the engine and trusted host. */
export type Access = ReturnType<typeof createAccess>
