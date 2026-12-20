import { fork } from 'node:child_process'
import type { AgentRole, LogSink } from '../contracts.js'
import { check, runtimeError } from '../common.js'
import { attachChildStderrLog, forwardChildLog } from './log-pipe.js'
import {
    childMessageSchema,
    decode,
    encode,
    type ChildMessage,
    type HostMessage,
    type InitMessage,
} from './protocol.js'

/** Allowlisted Windows system, TLS certificate and proxy environment keys for trusted child agents. */
export const AGENT_TRANSPORT_ENV_KEYS = [
    'SystemRoot',
    'WINDIR',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_USE_ENV_PROXY',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
] as const

/** Copy only explicitly allowlisted defined keys from the supplied host environment. */
export function filterEnvironment(
    keys: readonly string[],
    baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
    return Object.fromEntries(
        keys.filter((key) => baseEnv[key] !== undefined).map((key) => [key, baseEnv[key]]),
    )
}

/** Pass only system and network settings to trusted agent processes, omitting unset keys. */
function transportEnvironment() {
    return filterEnvironment(AGENT_TRANSPORT_ENV_KEYS)
}

/** Callbacks receiving validated messages and fatal errors from one managed child process. */
export interface ChildHandlers {
    onMessage: (message: ChildMessage) => void
    onFailure: (error: Error) => void
}

/** Wait for a promise up to timeoutMs, returning true when settled before expiration. */
async function waitBrief(promise: Promise<void>, timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref()
    })
    try {
        return await Promise.race([promise.then(() => true), expired])
    } finally {
        if (timer) {
            clearTimeout(timer)
        }
    }
}

/** Optional logging metadata attached to forwarded IPC and stderr logs for one child. */
export interface ChildLogOptions {
    slot?: number
    onLog?: LogSink
}

/**
 * Spawn one isolated kernel or worker Node.js child process, perform its init handshake
 * and mediate bounded private IPC frames, stderr log capture and forced termination.
 */
export function spawnAgentProcess(
    module: URL,
    init: InitMessage,
    deadlineMs: number,
    initialHandlers: ChildHandlers,
    logOptions: ChildLogOptions = {},
) {
    const child = fork(module, [], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        execArgv: [],
        env: transportEnvironment(),
    })
    attachChildStderrLog(child.stderr, init.role, child.pid, logOptions.slot, logOptions.onLog)
    let handlers = initialHandlers
    let stopped = false
    let initialized = false
    let readyResolve: (() => void) | undefined
    let readyReject: ((error: Error) => void) | undefined
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))

    /** Settle the startup handshake once if still pending. */
    function settleReady(error?: Error) {
        const resolve = readyResolve
        const reject = readyReject
        readyResolve = undefined
        readyReject = undefined
        if (error) {
            reject?.(error)
            return
        }
        resolve?.()
    }

    /** Force-kill a live child process and await its OS exit and IPC teardown. */
    function terminate(error?: Error, notify = false) {
        if (stopped) {
            return closed
        }
        stopped = true
        settleReady(error ?? runtimeError('CANCELLED', 'Agent closed'))
        if (child.pid && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
        }
        if (notify && error) {
            handlers.onFailure(error)
        }
        return closed
    }

    /** Report unexpected process exit or IPC loss to the active handler. */
    function lost() {
        void terminate(runtimeError('AGENT_EXIT', 'Agent process exited unexpectedly'), true)
    }

    /** Encode and send one validated host control frame over private IPC. */
    function send(message: HostMessage) {
        check(!stopped, 'Agent process stopped', 'AGENT_EXIT')
        try {
            const payload = encode(message)
            child.send(payload, (error) => {
                if (error) {
                    lost()
                }
            })
        } catch {
            lost()
        }
    }

    /** Handle the initial ready/failed startup handshake before forwarding ordinary loop messages. */
    function handleInitReply(message: ChildMessage) {
        if (message.type === 'ready' && message.role === init.role) {
            initialized = true
            settleReady()
            return
        }
        if (message.type === 'failed') {
            const error = runtimeError(message.code, message.message ?? 'Agent initialization failed')
            void terminate(error, false)
            return
        }
        void terminate(runtimeError('AGENT_PROTOCOL', 'Invalid agent startup reply'), true)
    }

    /** Validate every inbound IPC frame before dispatching to startup or active loop handlers. */
    function receive(raw: unknown) {
        if (stopped) {
            return
        }
        let message: ChildMessage
        try {
            message = childMessageSchema.parse(decode(raw))
        } catch {
            void terminate(runtimeError('AGENT_PROTOCOL', 'Invalid agent reply'), true)
            return
        }
        if (message.type === 'log') {
            forwardChildLog(message, init.role, child.pid, logOptions.slot, logOptions.onLog)
            return
        }
        if (!initialized) {
            handleInitReply(message)
            return
        }
        handlers.onMessage(message)
    }

    const ready = new Promise<void>((resolve, reject) => {
        readyResolve = resolve
        readyReject = reject
        const timer = setTimeout(
            () => void terminate(runtimeError('TIMEOUT', 'Agent startup deadline exceeded'), true),
            deadlineMs,
        )
        timer.unref()
        /** Clear the startup timer once ready settles in either direction. */
        const clear = () => clearTimeout(timer)
        const originalResolve = readyResolve
        const originalReject = readyReject
        /** Disarm startup timeout on successful handshake. */
        readyResolve = () => {
            clear()
            originalResolve()
        }
        /** Disarm startup timeout on startup failure. */
        readyReject = (error) => {
            clear()
            originalReject(error)
        }
    })

    child.on('error', lost)
    child.once('disconnect', lost)
    child.once('exit', lost)
    child.on('message', receive)
    send(init)

    /** Arm one per-turn inference deadline timer, returning a disarm callback. */
    function armDeadline(onTimeout: () => void) {
        const timer = setTimeout(onTimeout, deadlineMs)
        timer.unref()
        /** Cancel the turn deadline once the model decision settles. */
        return () => clearTimeout(timer)
    }

    /** Ask an idle or finished child to exit cleanly, escalating to SIGKILL on timeout. */
    async function gracefulClose() {
        if (stopped) {
            return closed
        }
        try {
            send({ type: 'shutdown' })
        } catch {
            return terminate()
        }
        stopped = true
        settleReady(runtimeError('CANCELLED', 'Agent closed'))
        if (await waitBrief(closed, 500)) {
            return
        }
        if (child.pid && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
        }
        await closed
    }

    return {
        pid: child.pid ?? null,
        role: init.role as AgentRole,
        ready,
        closed,
        send,
        armDeadline,
        gracefulClose,
        /** Immediately terminate the child process without reporting an unexpected failure. */
        kill: () => terminate(),
        /** Swap active message/failure callbacks when a reusable worker changes state. */
        setHandlers: (next: ChildHandlers) => {
            handlers = next
        },
        /** Report whether this child process has already stopped or begun shutdown. */
        isStopped: () => stopped,
    }
}

/** Represents one forked kernel or worker process managed over private IPC. */
export type ManagedAgentProcess = ReturnType<typeof spawnAgentProcess>
