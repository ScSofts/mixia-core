import console from 'node:console'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { clearTimeout, setImmediate, setTimeout } from 'node:timers'
import { createRpcPeer, rpcError } from 'mixia-rpc'

const args = process.argv.slice(2)
const pathIndex = args.indexOf('--path')
const dataDir = pathIndex >= 0 ? args[pathIndex + 1] : process.cwd()
const failStartup = args.includes('--fail-startup')
const versionTag = args.find((arg) => arg.startsWith('--tag='))?.slice(6) ?? 'fake-v1'

if (failStartup) {
    console.error('simulated startup failure')
    process.exit(2)
}

const statePath = join(dataDir, 'fake-core-sessions.json')
const startedAt = Date.now()
let hangHeartbeat = false
let cancelledSlow = 0
let peer

/** Read persisted fake sessions from the test data directory. */
function readSessions() {
    try {
        return JSON.parse(readFileSync(statePath, 'utf8'))
    } catch {
        return []
    }
}

/** Persist fake sessions into the test data directory. */
function writeSessions(sessions) {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(statePath, JSON.stringify(sessions))
}

/** Sleep for delayMs unless aborted early by the request signal. */
function waitAbortable(delayMs, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve(true)
        }, delayMs)
        /** Reject immediately when the caller cancels this slow test operation. */
        function onAbort() {
            clearTimeout(timer)
            reject(rpcError('CANCELLED', 'Cancelled'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

const handlers = {
    /** Report operational liveness unless hangHeartbeat test mode is enabled. */
    'server.heartbeat': () => {
        if (hangHeartbeat) {
            return new Promise(() => undefined)
        }
        return {
            status: 'ok',
            time: Date.now(),
            uptime_ms: Math.max(0, Date.now() - startedAt),
            active_tasks: readSessions().filter((s) => s.status === 'running').length,
            pending_permissions: 0,
        }
    },
    /** Gracefully acknowledge drain and exit after flushing the response. */
    'server.drain': () => {
        setImmediate(() => {
            void peer.drain(200).then(() => process.exit(0))
        })
        return { drained: true, cancelled_kernels: 0 }
    },
    /** Return persisted fake session summaries. */
    'session.list': () => readSessions(),
    /** Record a running kernel session and emit a task_created runtime event. */
    'kernel.start': (params) => {
        const tid = '00000000-0000-7000-8000-' + String(Date.now()).padStart(12, '0').slice(-12)
        const workspace = typeof params.workspace_id === 'string' ? params.workspace_id : 'default'
        const sessions = readSessions()
        sessions.push({ tid, workspace_id: workspace, created_at: Date.now(), status: 'running' })
        writeSessions(sessions)
        peer.notify('runtime.event', {
            type: 'task_created',
            time: Date.now(),
            tid,
            kernel_tid: tid,
            workspace_id: workspace,
        })
        return { tid, workspace_id: workspace }
    },
    /** Record a resumed kernel session without altering the prior checkpoint. */
    'session.resume': (params) => {
        const tid = '00000000-0000-7000-9000-' + String(Date.now()).padStart(12, '0').slice(-12)
        const sessions = readSessions()
        const prior = sessions.find((s) => s.tid === params.tid)
        const workspace = prior?.workspace_id ?? 'default'
        sessions.push({ tid, workspace_id: workspace, created_at: Date.now(), status: 'accepted' })
        writeSessions(sessions)
        return { tid, workspace_id: workspace }
    },
    /** Return version tag and selected environment values for security assertions. */
    'test.info': () => ({
        tag: versionTag,
        pid: process.pid,
        openai: process.env.OPENAI_API_KEY ?? null,
        chatKey: process.env.MIXIA_CHAT_KEY ?? null,
        daemonToken: process.env.MIXIA_DAEMON_TOKEN ?? null,
        cancelled: cancelledSlow,
    }),
    /** Delay by params.ms and echo params.tag to exercise concurrency and cancellation. */
    'test.slow': async (params, context) => {
        try {
            await waitAbortable(Number(params.ms ?? 30), context.signal)
        } catch (error) {
            if (context.signal.aborted) {
                cancelledSlow += 1
            }
            throw error
        }
        return { tag: params.tag ?? null, version: versionTag }
    },
    /** Cause subsequent server.heartbeat calls to hang indefinitely. */
    'test.hang_heartbeat': () => {
        hangHeartbeat = true
        return { hanging: true }
    },
    /** Terminate the process abruptly with exit code 17 to simulate an unexpected crash. */
    'test.crash': () => {
        setTimeout(() => process.exit(17), 10)
        return { crashing: true }
    },
}

peer = createRpcPeer({
    input: process.stdin,
    output: process.stdout,
    /** Route fake-core test RPC methods to the registered handler table. */
    dispatch: (method, params, context) => {
        if (!Object.hasOwn(handlers, method)) {
            throw rpcError('UNKNOWN_METHOD', 'Unknown method')
        }
        return handlers[method](params, context)
    },
    localCapabilities: {
        peer: 'fake-core',
        version: versionTag,
        bidirectional: true,
        cancel: true,
        drain: true,
    },
})

await Promise.race([peer.inputClosed, peer.closed])
await peer.drain(200)
