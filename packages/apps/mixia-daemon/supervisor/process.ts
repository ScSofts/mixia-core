import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { z } from 'zod'
import { createRpcPeer, rpcError, type RpcCallOptions, type RpcCapabilities, type RpcPeer } from 'mixia-rpc'
import type { ProcessInventory } from 'mixia-core'
import type { CoreLaunchMode, CoreVersionTarget } from '../versions/registry.js'
import type { HeartbeatSnapshot } from './heartbeat.js'

const heartbeatSchema = z.strictObject({
    status: z.literal('ok'),
    time: z.number().nonnegative(),
    uptime_ms: z.number().nonnegative(),
    active_tasks: z.int().nonnegative(),
    pending_permissions: z.int().nonnegative(),
})

const drainOutcomeSchema = z.strictObject({
    drained: z.boolean(),
    cancelled_kernels: z.int().nonnegative(),
})

/** Reports the exit signal or status code of a supervised mixia-cli child process. */
export interface CoreExitInfo {
    code: number | null
    signal: NodeJS.Signals | null
    error?: Error
}

/** Configures spawning and wrapping one supervised mixia-cli process. */
export interface SpawnCoreOptions {
    target: CoreVersionTarget
    dataDir: string
    workspace?: string
    env: NodeJS.ProcessEnv
    stderrLimit: number
    onNotification: (method: string, params: Record<string, unknown>) => void
    onExit: (info: CoreExitInfo) => void
}

/** Handle to one active core instance (hosted directly in-daemon or as an external child). */
export interface ManagedCoreProcess {
    readonly pid: number | undefined
    readonly mode: CoreLaunchMode
    readonly versionId: string
    readonly startedAt: number
    readonly peer?: RpcPeer
    /** Execute one JSON-RPC 2.0 core method against this managed core instance. */
    call<T = unknown>(method: string, params?: Record<string, unknown>, options?: RpcCallOptions): Promise<T>
    /** Perform optional rpc.hello negotiation and initial server.heartbeat within timeoutMs. */
    verifyStartup(
        timeoutMs: number,
    ): Promise<{ capabilities: RpcCapabilities | null; heartbeat: HeartbeatSnapshot }>
    /** Send a single server.heartbeat probe and validate its snapshot. */
    probeHeartbeat(timeoutMs: number): Promise<HeartbeatSnapshot>
    /** Attempt graceful server.drain, then SIGTERM and SIGKILL fallback until the process exits. */
    gracefulStop(
        drainTimeoutMs: number,
        killGraceMs: number,
    ): Promise<{ drained: boolean; cancelled_kernels: number }>
    /** Terminate the child process immediately and await process exit. */
    forceKill(): Promise<void>
    /** Return the most recent bounded child stderr diagnostic lines. */
    stderrTail(): string[]
    /** Return live kernel and reusable worker process metadata when hosted directly. */
    processes?: () => ProcessInventory
}

/** Race a promise against a millisecond timeout, returning false if the deadline expires. */
async function waitOrTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref()
    })
    try {
        return await Promise.race([promise.then(() => true), timeout])
    } finally {
        if (timer) {
            clearTimeout(timer)
        }
    }
}

/** Append incoming stderr chunks into a bounded line ring buffer. */
function attachStderrRing(stream: Readable, maxLines: number): () => string[] {
    const lines: string[] = []
    let remainder = ''

    /** Push one completed line into the ring buffer, dropping the oldest when full. */
    function pushLine(line: string) {
        if (!line) {
            return
        }
        lines.push(line)
        if (lines.length > maxLines) {
            lines.shift()
        }
    }

    stream.on('data', (chunk: Buffer | string) => {
        remainder += chunk.toString('utf8')
        const parts = remainder.split(/\r?\n/)
        remainder = parts.pop() ?? ''
        parts.forEach(pushLine)
    })

    /** Return the bounded tail of captured child stderr lines. */
    return () => (remainder ? [...lines, remainder].slice(-maxLines) : [...lines])
}

/** Send a termination signal safely when the child process is still alive. */
function signalChild(child: ChildProcessByStdio<Writable, Readable, Readable>, signal: NodeJS.Signals) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return
    }
    try {
        child.kill(signal)
    } catch {
        return
    }
}

/** Escalate from graceful exit wait to SIGTERM and finally SIGKILL until the child exits. */
async function terminateWithEscalation(
    child: ChildProcessByStdio<Writable, Readable, Readable>,
    exitPromise: Promise<CoreExitInfo>,
    killGraceMs: number,
) {
    const grace = Math.max(250, killGraceMs)
    if (await waitOrTimeout(exitPromise, grace)) {
        return
    }
    signalChild(child, 'SIGTERM')
    if (await waitOrTimeout(exitPromise, grace)) {
        return
    }
    signalChild(child, 'SIGKILL')
    await exitPromise
}

/** Spawn one mixia-cli child process over private stdio pipes and attach a mixia-rpc peer. */
export function spawnCoreProcess(options: SpawnCoreOptions): ManagedCoreProcess {
    const startedAt = Date.now()
    const args = [
        options.target.entry,
        '--path',
        options.dataDir,
        ...(options.workspace ? [options.workspace] : []),
        ...options.target.args,
    ]
    const child = spawn(options.target.command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        env: options.env,
        windowsHide: true,
    })

    const stderrTail = attachStderrRing(child.stderr, options.stderrLimit)
    let exited = false
    /** Placeholder resolver replaced synchronously by the exit promise below. */
    let resolveExit: (info: CoreExitInfo) => void = () => undefined
    const exitPromise = new Promise<CoreExitInfo>((resolve) => {
        resolveExit = resolve
    })

    /** Report child process termination exactly once to waiters and supervisor listeners. */
    function finishExit(info: CoreExitInfo) {
        if (exited) {
            return
        }
        exited = true
        resolveExit(info)
        options.onExit(info)
    }

    child.once('exit', (code, signal) => finishExit({ code, signal }))
    child.once('error', (error) => finishExit({ code: null, signal: null, error }))

    const peer = createRpcPeer({
        input: child.stdout,
        output: child.stdin,
        /** Reject unexpected inbound requests from core until bidirectional callbacks are registered. */
        dispatch: () => {
            throw rpcError('UNKNOWN_METHOD', 'Unknown daemon callback method')
        },
        onNotification: options.onNotification,
        localCapabilities: {
            peer: 'mixia-daemon',
            version: '0.1.0',
            bidirectional: true,
            cancel: true,
            drain: true,
        },
    })

    /** Invoke server.heartbeat and validate its structured health snapshot. */
    async function probeHeartbeat(timeoutMs: number): Promise<HeartbeatSnapshot> {
        const raw = await peer.call<unknown>('server.heartbeat', {}, { timeoutMs })
        const parsed = heartbeatSchema.safeParse(raw)
        if (!parsed.success) {
            throw rpcError('INVALID', 'Invalid server.heartbeat response')
        }
        return parsed.data
    }

    /** Verify child startup via optional rpc.hello handshake and initial server.heartbeat. */
    async function verifyStartup(timeoutMs: number) {
        const deadline = Date.now() + timeoutMs
        const capabilities = await peer.hello({ timeoutMs })
        const remaining = Math.max(100, deadline - Date.now())
        const heartbeat = await probeHeartbeat(remaining)
        return { capabilities, heartbeat }
    }

    /** Request server.drain if supported, close stdin, escalate SIGTERM -> SIGKILL if needed. */
    async function gracefulStop(drainTimeoutMs: number, killGraceMs: number) {
        let outcome = { drained: false, cancelled_kernels: 0 }
        if (!exited) {
            try {
                const raw = await peer.call<unknown>(
                    'server.drain',
                    { timeout_ms: drainTimeoutMs },
                    { timeoutMs: drainTimeoutMs + 1_000 },
                )
                const parsed = drainOutcomeSchema.safeParse(raw)
                if (parsed.success) {
                    outcome = parsed.data
                }
            } catch {
                outcome = { drained: false, cancelled_kernels: 0 }
            }
        }
        await peer.close()
        child.stdin.end()
        await terminateWithEscalation(child, exitPromise, killGraceMs)
        return outcome
    }

    /** Hard-terminate an unresponsive child immediately and await exit cleanup. */
    async function forceKill() {
        await peer.close()
        child.stdin.destroy()
        signalChild(child, 'SIGKILL')
        await exitPromise
    }

    return {
        pid: child.pid,
        mode: 'external',
        versionId: options.target.id,
        startedAt,
        peer,
        /** Forward one JSON-RPC 2.0 call over stdio to the external core child process. */
        call: (method, params, callOptions) => peer.call(method, params, callOptions),
        verifyStartup,
        probeHeartbeat,
        gracefulStop,
        forceKill,
        stderrTail,
    }
}
