import { z } from 'zod'
import { rpcError, type DispatchContext } from 'mixia-rpc'
import type { Supervisor } from '../supervisor/supervisor.js'
import type { RecoveryStore } from '../supervisor/recovery.js'
import { versionIdSchema, type VersionRegistry } from '../versions/registry.js'

const empty = z.strictObject({})
const timeoutParam = z.strictObject({ drain_timeout_ms: z.int().nonnegative().max(300_000).optional() })
const dismissParam = z.strictObject({ tid: z.string().min(1) })
const registerParam = z.strictObject({
    id: versionIdSchema,
    entry: z.string().trim().min(1),
    command: z.string().trim().min(1).optional(),
    args: z.array(z.string()).optional(),
    label: z.string().trim().min(1).optional(),
})
const removeParam = z.strictObject({ id: versionIdSchema })
const switchParam = z.strictObject({
    id: versionIdSchema,
    drain_timeout_ms: z.int().nonnegative().max(300_000).optional(),
    rollback_on_failure: z.boolean().optional(),
})
const reloadSecretsParam = z.strictObject({ restart: z.boolean().optional() })

const reservedControlMethods = new Set(['rpc.hello', 'rpc.cancel', 'server.drain'])

/** Dependencies wired into the daemon JSON-RPC method router. */
export interface DaemonMethodDependencies {
    supervisor: Supervisor
    registry: VersionRegistry
    recovery: RecoveryStore
    secretsFile: string
    clientCount: () => number
}

/** Validate a Zod parameter schema and throw a structured JSON-RPC -32602 error on mismatch. */
function parseParams<T>(schema: z.ZodType<T>, params: Record<string, unknown>): T {
    const parsed = schema.safeParse(params)
    if (!parsed.success) {
        throw rpcError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid parameters')
    }
    return parsed.data
}

/**
 * Create the JSON-RPC 2.0 router handling daemon.* control methods locally and proxying
 * all mixia-core API methods cleanly to the supervised mixia-cli child process.
 */
export function createDaemonRouter(deps: DaemonMethodDependencies) {
    const daemonMethods: Record<string, (params: Record<string, unknown>) => unknown> = {
        /** Return daemon supervision status, health snapshot and connected client count. */
        'daemon.status': (params) => {
            parseParams(empty, params)
            return {
                ...deps.supervisor.status(),
                connected_clients: deps.clientCount(),
            }
        },
        /** Gracefully drain and restart the supervised mixia-cli process. */
        'daemon.restart': (params) => {
            const { drain_timeout_ms } = parseParams(timeoutParam, params)
            return deps.supervisor.restart(drain_timeout_ms)
        },
        /** Gracefully drain and stop mixia-cli without scheduling automatic restart. */
        'daemon.drain': (params) => {
            const { drain_timeout_ms } = parseParams(timeoutParam, params)
            return deps.supervisor.drain(drain_timeout_ms)
        },
        /** List sessions interrupted by a crash that await explicit client session.resume. */
        'daemon.recovery.list': (params) => {
            parseParams(empty, params)
            return deps.recovery.list()
        },
        /** Dismiss an interrupted session marker once handled or abandoned. */
        'daemon.recovery.dismiss': async (params) => {
            const { tid } = parseParams(dismissParam, params)
            await deps.recovery.dismiss(tid)
            return null
        },
        /** List all registered core versions alongside the active and currently running IDs. */
        'daemon.versions.list': (params) => {
            parseParams(empty, params)
            return {
                ...deps.registry.list(),
                running: deps.supervisor.runningVersionId() ?? null,
            }
        },
        /** Register a validated mixia-cli launch target in versions.json. */
        'daemon.versions.register': (params) => {
            const input = parseParams(registerParam, params)
            return deps.registry.register(input)
        },
        /** Remove an inactive core version target from versions.json. */
        'daemon.versions.remove': async (params) => {
            const { id } = parseParams(removeParam, params)
            await deps.registry.remove(id, deps.supervisor.runningVersionId())
            return null
        },
        /** Drain current core, switch to another registered version and rollback on startup failure. */
        'daemon.versions.switch': (params) => {
            const input = parseParams(switchParam, params)
            return deps.supervisor.switchVersion(input.id, {
                drainTimeoutMs: input.drain_timeout_ms,
                rollbackOnFailure: input.rollback_on_failure,
            })
        },
        /** List configured secret key names without ever exposing secret values. */
        'daemon.secrets.list': (params) => {
            parseParams(empty, params)
            return {
                keys: deps.supervisor.secretKeys(),
                file: deps.secretsFile,
            }
        },
        /** Reload secrets.env from disk and optionally restart core to apply updated credentials. */
        'daemon.secrets.reload': (params) => {
            const input = parseParams(reloadSecretsParam, params)
            return deps.supervisor.reloadSecrets({ restart: input.restart })
        },
    }

    /** Route a validated JSON-RPC 2.0 call to either a daemon.* handler or the supervised core. */
    function dispatch(method: string, params: Record<string, unknown>, context: DispatchContext): unknown {
        if (reservedControlMethods.has(method)) {
            throw rpcError('DENIED', `Method "${method}" is reserved for daemon-core control`)
        }
        if (Object.hasOwn(daemonMethods, method)) {
            return daemonMethods[method]!(params)
        }
        if (method.startsWith('daemon.')) {
            throw rpcError('UNKNOWN_METHOD', 'Unknown daemon method: ' + method)
        }
        return deps.supervisor.callCore(method, params, { signal: context.signal })
    }

    return { dispatch }
}
