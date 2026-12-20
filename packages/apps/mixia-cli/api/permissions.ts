import { z } from 'zod'
import { check, nonempty, stringsSchema, type Runtime } from 'mixia-core'
import { task, method, empty, ack } from './method.js'
const grant = task.extend({ abilities: stringsSchema.min(1) })

const permission = task.extend({
    id: nonempty,
    kernel_tid: nonempty,
    abilities: stringsSchema,
    approver: z.literal('user'),
    reason: nonempty,
})

/** Register user decisions and direct grant changes for the current runtime. */
export function permissionMethods(runtime: Runtime) {
    /** Select only requests awaiting the user rather than an ancestor agent. */
    const requests = () => runtime.requests().filter((request) => request.approver === 'user')
    return {
        'permission.request.list': method(empty, permission.array(), requests),
        'permission.request.decide': method(
            z.strictObject({ request_id: nonempty, approve: z.boolean() }),
            ack,
            (p) => {
                check(
                    requests().some((r) => r.id === p.request_id),
                    'Unknown user request',
                    'NOT_FOUND',
                )
                return runtime.decide(p.request_id, p.approve)
            },
        ),
        'permission.grant': method(grant, ack, (p) => runtime.grant(p.tid, p.abilities)),
        'permission.revoke': method(grant, ack, (p) => runtime.revoke(p.tid, p.abilities)),
    }
}
