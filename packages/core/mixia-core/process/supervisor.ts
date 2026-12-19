import { fork } from 'node:child_process'
import type { AgentFactory, Executor, Response } from '../contracts.js'
import { check, runtimeError, uuid } from '../common.js'
import { decode, encode, reply } from './protocol.js'

const transportKeys = [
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
]

/** Pass only system and network settings to trusted agents, omitting unset keys. */
function transportEnvironment() {
    return Object.fromEntries(
        transportKeys.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]),
    )
}

/** Exactly one in-flight turn per private channel. Cleanup removes both deadline and abort hooks. */
interface Pending {
    turn: string
    resolve: (value: Response) => void
    reject: (error: unknown) => void
    cleanup: () => void
}

/**
 * Create a trusted Node agent factory. The module must call serveAgent on startup.
 * Settings must be JSON serializable and travel once via IPC, never command-line
 * arguments. Deadlines include startup in milliseconds. No requests are replayed.
 */
export function processAgents(module: URL, settings: unknown, deadlineMs: number): AgentFactory {
    check(
        Number.isSafeInteger(deadlineMs) && deadlineMs > 0 && deadlineMs <= 2147483647,
        'Invalid agent deadline',
    )
    /** Spawn one isolated decision process for this assignment. */
    return (identity, fail) => {
        const child = fork(module, [], {
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            execArgv: [],
            env: transportEnvironment(),
        })
        let pending: Pending | undefined
        let stopped = false
        let initialized = false
        const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))

        /** Settle at most one turn and detach its deadline regardless of the outcome. */
        function take() {
            const entry = pending
            pending = undefined
            entry?.cleanup()
            return entry
        }

        /** End the process before allowing its slot to be handed to any other task. */
        function terminate(error: Error, unexpected = false) {
            if (stopped) {
                return closed
            }
            stopped = true
            const entry = take()
            entry?.reject(error)
            if (child.pid && child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL')
            }
            if (unexpected && !entry) {
                fail(error)
            }
            return closed
        }

        /** Fail the owning task on premature exit, including while waiting between turns. */
        function lost() {
            void terminate(runtimeError('AGENT_EXIT', 'Agent process exited unexpectedly'), true)
        }

        /** Reject out-of-order, duplicate and malformed replies before core sees their contents. */
        function receive(raw: unknown) {
            if (stopped) {
                return
            }
            try {
                const { assignment, turn, outcome } = reply.parse(decode(raw))
                check(assignment === identity.assignment && turn === pending?.turn, 'Unexpected agent reply')
                const entry = take()!
                if ('error' in outcome) {
                    entry.reject(runtimeError(outcome.error, 'Agent decision failed'))
                    return
                }
                entry.resolve(outcome.response)
            } catch {
                void terminate(runtimeError('AGENT_PROTOCOL', 'Invalid agent reply'), true)
            }
        }

        child.on('error', lost)
        child.once('disconnect', lost)
        child.once('exit', lost)
        child.on('message', receive)

        /** Send only authorized model input, binding replies and cancellation to this turn. */
        const execute: Executor = ({ task, model, messages, tools, signal, generation }) => {
            return new Promise<Response>((resolve, reject) => {
                signal.throwIfAborted()
                check(
                    !pending &&
                        !stopped &&
                        identity.tid === task.tid &&
                        identity.kernel_tid === task.kernel_tid,
                    'Inactive assignment',
                    'AGENT_EXIT',
                )
                const turn = uuid()
                const data = encode({
                    turn,
                    assignment: identity.assignment,
                    init: initialized ? undefined : { identity, settings },
                    input: { model, messages, tools, generation },
                })
                initialized = true
                /** Hard-stop unresponsive code, even if the child event loop is blocked. */
                function cancel() {
                    void terminate(runtimeError('CANCELLED', 'Agent cancelled'))
                }
                const timer = setTimeout(
                    () => void terminate(runtimeError('TIMEOUT', 'Agent deadline exceeded')),
                    deadlineMs,
                )
                signal.addEventListener('abort', cancel, { once: true })
                pending = {
                    turn,
                    resolve,
                    reject,
                    /** Disarm turn-specific cancellation before reusing this agent. */
                    cleanup() {
                        signal.removeEventListener('abort', cancel)
                        clearTimeout(timer)
                    },
                }
                try {
                    child.send(data, (error) => {
                        if (error) {
                            lost()
                        }
                    })
                } catch {
                    lost()
                }
            })
        }

        return {
            execute,
            /** Explicit retirement does not report an unexpected exit to the task. */
            close: () => terminate(runtimeError('CANCELLED', 'Assignment closed')),
        }
    }
}
