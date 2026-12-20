import { z } from 'zod'
import { completed, offsetSchema, type Runtime } from 'mixia-core'
import { empty, method } from './method.js'

const size = z.int().positive()
const pool = z.strictObject({ maximum: size, allocated: z.int().nonnegative(), busy: z.int().nonnegative() })

/** Validates the operational liveness snapshot returned by server.heartbeat. */
export const heartbeatResultSchema = z.strictObject({
    status: z.literal('ok'),
    time: offsetSchema,
    uptime_ms: offsetSchema,
    active_tasks: offsetSchema,
    pending_permissions: offsetSchema,
})

const drainParams = z.strictObject({
    timeout_ms: z.int().nonnegative().max(300_000).optional(),
})

/** Validates the structured outcome returned by server.drain. */
export const drainResultSchema = z.strictObject({
    drained: z.boolean(),
    cancelled_kernels: offsetSchema,
})

/** Snapshot returned by server.heartbeat. */
export type HeartbeatSnapshot = z.infer<typeof heartbeatResultSchema>

/** Reports the outcome of a graceful server.drain operation. */
export type DrainOutcome = z.infer<typeof drainResultSchema>

/** Register server liveness, worker pool and graceful drain methods for the local API. */
export function serverMethods(
    runtime: Runtime,
    onDrain: (timeoutMs: number) => Promise<DrainOutcome>,
    startedAt = Date.now(),
) {
    /** Return current server liveness, uptime and active operational counts. */
    function heartbeat() {
        const now = Date.now()
        const active_tasks = runtime.tree().filter((task) => !completed(task.status)).length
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
        'server.heartbeat': method(empty, heartbeatResultSchema, heartbeat),
        'server.drain': method(drainParams, drainResultSchema, ({ timeout_ms }) =>
            onDrain(timeout_ms ?? 10_000),
        ),
        'worker.pool.status': method(empty, pool, runtime.workerPool.status),
        'worker.pool.resize': method(z.strictObject({ maximum: size }), pool, ({ maximum }) => {
            runtime.workerPool.resize(maximum)
            return runtime.workerPool.status()
        }),
    }
}
