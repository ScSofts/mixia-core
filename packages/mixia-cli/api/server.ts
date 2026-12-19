import { z } from 'zod'
import { offsetSchema, type Runtime, type TaskStatus } from 'mixia-core'
import { empty, method } from './method.js'

const terminalStatuses = new Set<TaskStatus>(['accepted', 'cancelled', 'failed'])

const size = z.int().positive()
const pool = z.strictObject({ maximum: size, allocated: z.int().nonnegative(), busy: z.int().nonnegative() })

const heartbeatResult = z.strictObject({
    status: z.literal('ok'),
    time: offsetSchema,
    uptime_ms: offsetSchema,
    active_tasks: offsetSchema,
    pending_permissions: offsetSchema,
})

/** Register server liveness and operational health methods for the local API. */
export function serverMethods(runtime: Runtime, startedAt = Date.now()) {
    /** Return current server liveness, uptime and active operational counts. */
    function heartbeat() {
        const now = Date.now()
        const active_tasks = runtime.tree().filter((task) => !terminalStatuses.has(task.status)).length
        const pending_permissions = runtime.requests().filter((request) => request.approver === 'user').length
        return {
            status: 'ok' as const,
            time: now,
            uptime_ms: Math.max(0, now - startedAt),
            active_tasks,
            pending_permissions,
        }
    }

    return {
        'server.heartbeat': method(empty, heartbeatResult, heartbeat),
        'worker.pool': method(empty, pool, runtime.workerPool.status),
        'worker.resize': method(z.strictObject({ maximum: size }), pool, ({ maximum }) => {
            runtime.workerPool.resize(maximum)
            return runtime.workerPool.status()
        }),
    }
}
