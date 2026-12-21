import { loadConfiguration } from 'mixia-config'
import type { LogSink, Storage } from 'mixia-core'
import { acquireHome, createApi, createServer, eventNotification, failure } from 'mixia-cli'
import { fromRpcError, rpcError, type RpcCallOptions } from 'mixia-rpc'
import type { CoreVersionTarget } from '../versions/registry.js'
import type { HeartbeatSnapshot } from './heartbeat.js'
import type { ManagedCoreProcess } from './process.js'
import type { DaemonSandboxController } from './sandbox.js'

/** Configures direct in-daemon hosting of mixia-core, kernel processes and worker pool. */
export interface DirectCoreOptions {
    target: CoreVersionTarget
    dataDir: string
    workspace?: string
    kernelEntry?: URL
    workerEntry?: URL
    sandbox?: DaemonSandboxController
    onLog?: LogSink
    onNotification: (method: string, params: Record<string, unknown>) => void
}

/** Race a promise against an optional AbortSignal for responsive RPC call cancellation. */
async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return promise
    }
    if (signal.aborted) {
        throw rpcError('CANCELLED', 'Request cancelled')
    }
    let onAbort: (() => void) | undefined
    const cancelled = new Promise<never>((_, reject) => {
        /** Reject immediately when the client disconnects or cancels the request. */
        onAbort = () => reject(rpcError('CANCELLED', 'Request cancelled'))
        signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
        return await Promise.race([promise, cancelled])
    } finally {
        if (onAbort) {
            signal.removeEventListener('abort', onAbort)
        }
    }
}

/**
 * Host mixia-core directly inside mixia-daemon without spawning an intermediate mixia-cli process.
 * The daemon directly owns runtime state, workspaces, permissions, dedicated kernel processes
 * and the reusable pooled worker processes.
 */
export async function launchDirectCore(options: DirectCoreOptions): Promise<ManagedCoreProcess> {
    const startedAt = Date.now()
    const config = await loadConfiguration(options.dataDir)
    const releaseLease = await acquireHome(config.paths.root)
    let runtime: Awaited<ReturnType<typeof createServer>> | undefined
    let api: Awaited<ReturnType<typeof createApi>> | undefined
    const stopEvents = new AbortController()
    let eventLoop: Promise<void> = Promise.resolve()
    let closed = false
    const storageRef: { current?: Storage } = {}
    const sandboxBinding = options.sandbox?.attachRuntime(() => storageRef.current!)

    try {
        runtime = await createServer(config, {
            kernel: options.kernelEntry,
            worker: options.workerEntry,
            execution: sandboxBinding?.execution,
            packs: sandboxBinding?.packs,
            /** Capture runtime storage immediately so sandbox executions can acquire workspace locks. */
            onStorage: (storage) => {
                storageRef.current = storage
            },
            onLog: options.onLog,
        })
        api = await createApi(runtime, options.workspace ?? config.workspace)
    } catch (error) {
        await runtime?.close()
        await sandboxBinding?.execution.close?.()
        sandboxBinding?.detach()
        await releaseLease()
        throw fromRpcError(failure(error))
    }

    const activeRuntime = runtime
    const activeApi = api

    /** Forward validated runtime events directly into daemon WebSocket and recovery observers. */
    async function pumpEvents() {
        try {
            for await (const event of activeRuntime.stream(stopEvents.signal)) {
                const notification = eventNotification(event)
                options.onNotification(
                    notification.method,
                    notification.params as unknown as Record<string, unknown>,
                )
            }
        } catch {
            if (!stopEvents.signal.aborted) {
                return
            }
        }
    }

    eventLoop = pumpEvents()

    /** Execute one JSON-RPC 2.0 runtime method directly against the daemon-hosted API. */
    async function call<T = unknown>(
        method: string,
        params: Record<string, unknown> = {},
        callOptions?: RpcCallOptions,
    ): Promise<T> {
        if (closed) {
            throw rpcError('CORE_UNAVAILABLE', 'Direct runtime is closed', -32000)
        }
        if (callOptions?.signal?.aborted) {
            throw rpcError('CANCELLED', 'Request cancelled')
        }
        try {
            const pending = Promise.resolve(activeApi.dispatch(method, params)) as Promise<T>
            pending.catch(() => undefined)
            return await raceAbort(pending, callOptions?.signal)
        } catch (error) {
            throw fromRpcError(failure(error))
        }
    }

    /** Probe direct runtime health using the same server.heartbeat payload as stdio clients. */
    async function probeHeartbeat(): Promise<HeartbeatSnapshot> {
        return call<HeartbeatSnapshot>('server.heartbeat', {})
    }

    /** Release the event stream, runtime child processes and exclusive home lease once. */
    async function teardown() {
        if (closed) {
            return
        }
        closed = true
        stopEvents.abort()
        await activeRuntime.close()
        sandboxBinding?.detach()
        await eventLoop
        await releaseLease()
    }

    /** Drain active kernels up to drainTimeoutMs, shut down all kernel/worker children and release lease. */
    async function gracefulStop(drainTimeoutMs: number) {
        const outcome = closed
            ? { drained: true, cancelled_kernels: 0 }
            : await activeApi.drain(drainTimeoutMs)
        await teardown()
        return outcome
    }

    /** Immediately cancel active kernels, terminate child processes and release the home lease. */
    async function forceKill() {
        if (!closed) {
            await activeApi.close()
        }
        await teardown()
    }

    return {
        pid: process.pid,
        mode: 'direct',
        versionId: options.target.id,
        startedAt,
        call,
        /** Direct hosting needs no stdio handshake; verify via an immediate live heartbeat. */
        verifyStartup: async () => ({ capabilities: null, heartbeat: await probeHeartbeat() }),
        probeHeartbeat,
        gracefulStop,
        forceKill,
        /** Direct mode emits diagnostics on the daemon process itself rather than a child pipe. */
        stderrTail: () => [],
        /** Expose live managed kernel processes, reusable worker slots and pool capacity. */
        processes: () => activeRuntime.processes(),
    }
}
