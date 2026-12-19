import type { Registry, State } from '../task/registry.js'
import { terminal } from '../task/registry.js'
import type { Publish } from '../event/stream.js'
import { check } from '../common.js'
import { contains, type Catalog } from './catalog.js'

/** Checks a preset's declared capabilities and throws on unsupported delegation. */
export type Compatible = (preset: string, abilities: string[]) => void

/** Coordinate checked delegation, ancestor grants and recursive revocation. */
export function createGrants(reg: Registry, catalog: Catalog, publish: Publish, compatible: Compatible) {
    /** Expand the requested subset and verify the parent and worker can both support it. */
    function delegate(parent: State, preset: string, ids: readonly string[]) {
        const grants = catalog.expand(ids)
        check(contains(parent.task.abilities, grants), 'Cannot delegate missing abilities', 'DENIED')
        compatible(preset, grants)
        return grants
    }

    /** Find the nearest eligible approver and validate the entire path before granting access. */
    function route(s: State, abilities: string[]) {
        const path: State[] = []
        let approver: State | undefined = s
        while (approver && !contains(approver.task.abilities, abilities)) {
            path.push(approver)
            approver = reg.parent(approver)
        }
        path.filter((a) => a.task.parent_tid).forEach((a) => compatible(a.task.preset, abilities))
        return { path, approver }
    }

    /** Apply missing grants from the highest affected ancestor down to the requesting task. */
    function grant(s: State, abilities: string[]) {
        const { path } = route(s, abilities)
        path.reverse().forEach((a) => {
            a.task.abilities = [...new Set([...a.task.abilities, ...abilities])]
            publish({ type: 'ability_granted', tid: a.task.tid, abilities })
        })
    }

    /** Interrupt dependent operations and remove the specified leaves from every descendant. */
    function revoke(s: State, abilities: string[]) {
        s.task.abilities = s.task.abilities.filter((id) => !abilities.includes(id))
        if (s.operation?.abilities.some((id) => abilities.includes(id))) {
            s.operation.controller.abort()
        }
        publish({ type: 'ability_revoked', tid: s.task.tid, abilities })
        reg.children(s).forEach((child) => revoke(child, abilities))
    }

    /** Reject closed tasks before expanding and applying a grant change. */
    function change(s: State, ids: readonly string[], allow: boolean) {
        check(!terminal(s) && !s.controller.signal.aborted, 'Task closed')
        const apply = allow ? grant : revoke
        apply(s, catalog.expand(ids))
    }
    return { delegate, change, route }
}

/** Exposes the operations shared by direct delegation and approval requests. */
export type Grants = ReturnType<typeof createGrants>
