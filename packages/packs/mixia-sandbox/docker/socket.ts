import { runtimeError } from 'mixia-core'
import type { DockerClient, DockerExecOptions, DockerExecResult, ListedContainer } from './client.js'
import { callDockerJson, parseDockerError, requestDockerSocket, runHijackedExec } from './http.js'
import type { DockerCreatePayload } from './payload.js'

/** Resolve container ID, working directory and argv from structured or CLI exec options. */
function resolveExecTarget(options: DockerExecOptions): {
    containerId: string
    cwd: string
    argv: readonly string[]
} {
    if (options.containerId && options.argv) {
        return { containerId: options.containerId, cwd: options.cwd ?? '/workspace', argv: options.argv }
    }
    const wIndex = options.args.indexOf('-w')
    const cwd = wIndex >= 0 ? (options.args[wIndex + 1] ?? '/workspace') : '/workspace'
    const idIndex = wIndex >= 0 ? wIndex + 2 : 2
    const containerId = options.args[idIndex] ?? ''
    const argv = options.args.slice(idIndex + 1)
    return { containerId, cwd, argv }
}

/** Query the exit code of a completed Docker exec instance via GET /exec/{id}/json. */
async function readExecExitCode(socketPath: string, execId: string): Promise<number | null> {
    const info = await callDockerJson<{ ExitCode?: number | null }>(socketPath, {
        method: 'GET',
        path: `/exec/${encodeURIComponent(execId)}/json`,
        timeoutMs: 5_000,
    })
    return typeof info.ExitCode === 'number' ? info.ExitCode : null
}

/** Create a direct Docker Engine Unix-socket DockerClient eliminating per-call CLI spawns. */
export function createDockerSocketClient(socketPath = '/var/run/docker.sock'): DockerClient {
    return {
        /** Verify Docker Engine availability via GET /_ping. */
        ping: async (signal) => {
            const res = await requestDockerSocket(socketPath, {
                method: 'GET',
                path: '/_ping',
                timeoutMs: 10_000,
                signal,
            })
            if (res.status !== 200) {
                throw runtimeError('SANDBOX_DOCKER', parseDockerError(res.status, res.body))
            }
        },
        /** Reject raw CLI arg arrays because socket transport expects structured createFromSpec payloads. */
        create: () =>
            Promise.reject(
                runtimeError('SANDBOX_DOCKER', 'Socket DockerClient requires createFromSpec payload'),
            ),
        /** Create a hardened container directly via POST /containers/create. */
        createFromSpec: async (payload: DockerCreatePayload, signal?: AbortSignal) => {
            const created = await callDockerJson<{ Id: string }>(
                socketPath,
                {
                    method: 'POST',
                    path: '/containers/create',
                    body: payload,
                    timeoutMs: 30_000,
                    signal,
                },
                [201],
            )
            return created.Id
        },
        /** Start a created container via POST /containers/{id}/start. */
        start: async (containerId, signal) => {
            await callDockerJson(
                socketPath,
                {
                    method: 'POST',
                    path: `/containers/${encodeURIComponent(containerId)}/start`,
                    timeoutMs: 15_000,
                    signal,
                },
                [204, 304],
            )
        },
        /** Execute one command inside a container over a hijacked Docker Engine exec stream. */
        exec: async (options): Promise<DockerExecResult> => {
            if (options.signal.aborted) {
                return {
                    exitCode: null,
                    stdout: '',
                    stderr: '',
                    timedOut: false,
                    truncated: false,
                    aborted: true,
                }
            }
            const target = resolveExecTarget(options)
            const created = await callDockerJson<{ Id: string }>(
                socketPath,
                {
                    method: 'POST',
                    path: `/containers/${encodeURIComponent(target.containerId)}/exec`,
                    body: {
                        AttachStdin: true,
                        AttachStdout: true,
                        AttachStderr: true,
                        Tty: false,
                        WorkingDir: target.cwd,
                        Cmd: [...target.argv],
                    },
                    timeoutMs: Math.min(options.timeoutMs, 10_000),
                    signal: options.signal,
                },
                [201],
            )
            const stream = await runHijackedExec(socketPath, created.Id, options)
            if (stream.aborted || stream.timedOut) {
                return { exitCode: null, ...stream }
            }
            const exitCode = await readExecExitCode(socketPath, created.Id)
            return { exitCode, ...stream }
        },
        /** Send a signal (default SIGKILL) to all processes inside a container. */
        kill: async (containerId, signal = 'SIGKILL', timeoutMs = 10_000) => {
            await callDockerJson(
                socketPath,
                {
                    method: 'POST',
                    path: `/containers/${encodeURIComponent(containerId)}/kill?signal=${encodeURIComponent(signal)}`,
                    timeoutMs,
                },
                [204, 409],
            )
        },
        /** Remove a container via DELETE /containers/{id}?force=... */
        remove: async (containerId, force = true, timeoutMs = 15_000) => {
            await callDockerJson(
                socketPath,
                {
                    method: 'DELETE',
                    path: `/containers/${encodeURIComponent(containerId)}?force=${force ? '1' : '0'}`,
                    timeoutMs,
                },
                [204],
            )
        },
        /** Count live container processes via GET /containers/{id}/top. */
        countProcesses: async (containerId, timeoutMs = 5_000) => {
            const top = await callDockerJson<{ Processes?: unknown[][] | null }>(socketPath, {
                method: 'GET',
                path: `/containers/${encodeURIComponent(containerId)}/top?ps_args=${encodeURIComponent('-o pid')}`,
                timeoutMs,
            })
            return Array.isArray(top.Processes) ? top.Processes.length : 0
        },
        /** Query whether a container is currently running via GET /containers/{id}/json. */
        inspectRunning: async (containerId, timeoutMs = 5_000) => {
            try {
                const info = await callDockerJson<{ State?: { Running?: boolean } }>(socketPath, {
                    method: 'GET',
                    path: `/containers/${encodeURIComponent(containerId)}/json`,
                    timeoutMs,
                })
                return info.State?.Running === true
            } catch {
                return false
            }
        },
        /** List managed containers matching exact label key=value filters. */
        listByLabels: async (labels, timeoutMs = 10_000): Promise<ListedContainer[]> => {
            const filters = JSON.stringify({
                label: Object.entries(labels).map(([key, value]) => `${key}=${value}`),
            })
            const items = await callDockerJson<
                Array<{ Id?: string; State?: string; Labels?: Record<string, string> }>
            >(socketPath, {
                method: 'GET',
                path: `/containers/json?all=1&filters=${encodeURIComponent(filters)}`,
                timeoutMs,
            })
            return items
                .filter((item) => typeof item.Id === 'string' && item.Id.length > 0)
                .map((item) => ({
                    id: item.Id as string,
                    state: item.State ?? '',
                    labels: item.Labels ?? {},
                }))
        },
    }
}
