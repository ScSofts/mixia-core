import { createMessage, delivery } from '../message/create.js'
import { z } from 'zod'
import { validate } from '../schema.js'
import { check, uuid } from '../common.js'
import type { Registry, State } from '../task/registry.js'
import { wake } from '../task/state.js'
import type { Publish } from '../event/stream.js'
import type { PermissionRequest } from '../contracts.js'
import { contains, type Catalog } from './catalog.js'
import type { Grants } from './grants.js'
import type { Dependencies } from '../scheduler/dependencies.js'

/** Track pending grant requests until approval, denial or task cancellation. */
export function createRequests(
    reg: Registry,
    catalog: Catalog,
    publish: Publish,
    { route, change }: Grants,
    dependencies: Dependencies,
) {
    const pending = new Map<string, { request: PermissionRequest; finish: (approved: boolean) => void }>()

    /** Verify the assigned approver and current authority before applying a decision. */
    function decide(id: string, decision: unknown, actor?: State) {
        const approve = validate(z.boolean(), decision, 'approval')
        const entry = pending.get(id)
        check(entry, 'Unknown request')
        const { request } = entry
        if (actor) {
            check(actor.task.tid === request.approver, 'Wrong approver', 'DENIED')
            check(
                !approve || contains(actor.task.abilities, request.abilities),
                'Missing authority',
                'DENIED',
            )
        }
        if (approve) {
            change(reg.get(request.tid), request.abilities, true)
        }
        entry.finish(approve)
    }

    /** Return immediately for existing grants or wait for the selected ancestor or user. */
    function request(s: State, ids: string[], reason: string) {
        const abilities = catalog.expand(ids)
        if (contains(s.task.abilities, abilities)) {
            return true
        }
        const { approver: a } = route(s, abilities)
        const id = uuid()
        const req: PermissionRequest = {
            id,
            tid: s.task.tid,
            kernel_tid: s.task.kernel_tid,
            abilities,
            reason,
            approver: a?.task.tid ?? 'user',
        }
        const clearWait = a ? dependencies.approval(s.task.tid, a.task.tid) : undefined
        return new Promise<boolean>((resolve) => {
            /** Resolve the outstanding request as denied when its task aborts. */
            const cancel = () => finish(false)

            /** Remove the request and cancellation listener before settling the caller. */
            function finish(approved: boolean) {
                clearWait?.()
                pending.delete(id)
                s.controller.signal.removeEventListener('abort', cancel)
                if (!approved) {
                    publish({ type: 'ability_denied', tid: s.task.tid, abilities })
                }
                resolve(approved)
            }
            pending.set(id, { request: req, finish })
            s.controller.signal.addEventListener('abort', cancel, { once: true })
            publish({
                type: 'ability_requested',
                tid: req.tid,
                kernel_tid: req.kernel_tid,
                request_id: id,
                target: req.approver,
                abilities,
            })
            if (a) {
                a.inbox.push(
                    delivery(
                        req.approver,
                        createMessage({
                            role: 'user',
                            sender: { type: 'runtime' },
                            content: [{ type: 'permission', request: req }],
                        }),
                    ),
                )
                wake(a)
            }
        })
    }

    /** Resolve pending requests already covered by a direct grant to this child. */
    function fulfill(child: State) {
        /** Check task identity as well as all leaves requested by the child. */
        const matches = (r: PermissionRequest) =>
            r.tid === child.task.tid && contains(child.task.abilities, r.abilities)
        ;[...pending.values()]
            .filter((entry) => matches(entry.request))
            .forEach((entry) => entry.finish(true))
    }
    return {
        decide,
        request,
        fulfill,
        /** Return detached pending requests for routing and approval displays. */
        requests: () => [...pending.values()].map((e) => structuredClone(e.request)),
    }
}
