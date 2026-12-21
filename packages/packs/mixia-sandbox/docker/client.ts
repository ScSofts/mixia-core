import { execFile, spawn } from 'node:child_process'
import { runtimeError } from 'mixia-core'
import { buildLabelFilterArgs } from './args.js'

/** Parameters for running one command via `docker exec` with bounded streaming capture. */
export interface DockerExecOptions {
    readonly args: readonly string[]
    readonly stdin: string
    readonly timeoutMs: number
    readonly maxOutputBytes: number
    readonly signal: AbortSignal
}

/** Bounded outcome returned by one `docker exec` invocation. */
export interface DockerExecResult {
    readonly exitCode: number | null
    readonly stdout: string
    readonly stderr: string
    readonly timedOut: boolean
    readonly truncated: boolean
    readonly aborted: boolean
}

/** Summary of one managed container discovered via Docker label filtering. */
export interface ListedContainer {
    readonly id: string
    readonly state: string
    readonly labels: Record<string, string>
}

/**
 * Minimal container engine transport used by mixia-sandbox.
 * Isolates all Docker CLI process spawning so lifecycle and policy logic remain unit-testable.
 */
export interface DockerClient {
    /** Verify that the Docker daemon is reachable and responsive. */
    ping(signal?: AbortSignal): Promise<void>
    /** Create one stopped container from validated CLI arguments and return its full ID. */
    create(args: readonly string[], signal?: AbortSignal): Promise<string>
    /** Start an existing container by ID. */
    start(containerId: string, signal?: AbortSignal): Promise<void>
    /** Execute one command inside a running container with bounded stdout/stderr capture. */
    exec(options: DockerExecOptions): Promise<DockerExecResult>
    /** Send a signal (default SIGKILL) to all processes inside a container. */
    kill(containerId: string, signal?: string, timeoutMs?: number): Promise<void>
    /** Remove a container, optionally forcing termination if still running. */
    remove(containerId: string, force?: boolean, timeoutMs?: number): Promise<void>
    /** Count live processes currently running inside a container to detect stray descendants. */
    countProcesses(containerId: string, timeoutMs?: number): Promise<number>
    /** Check whether a container ID is still reported running by Docker. */
    inspectRunning(containerId: string, timeoutMs?: number): Promise<boolean>
    /** List all containers (running or stopped) matching every supplied label pair. */
    listByLabels(labels: Readonly<Record<string, string>>, timeoutMs?: number): Promise<ListedContainer[]>
}

const DOCKER_ENV_KEYS = [
    'PATH',
    'HOME',
    'USERPROFILE',
    'SystemRoot',
    'SYSTEMROOT',
    'WINDIR',
    'ComSpec',
    'COMSPEC',
    'TEMP',
    'TMP',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'XDG_RUNTIME_DIR',
] as const

/** Pass only OS path and Docker client connection variables when invoking the docker CLI. */
function dockerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return Object.fromEntries(
        DOCKER_ENV_KEYS.filter((key) => base[key] !== undefined).map((key) => [key, base[key]]),
    )
}

/** Accumulate UTF-8 output chunks up to maxBytes while tracking truncation without unbounded RAM growth. */
function createBoundedBuffer(maxBytes: number) {
    const chunks: Buffer[] = []
    let bytes = 0
    let truncated = false

    /** Append a chunk up to the remaining byte budget and ignore overflow bytes. */
    function push(chunk: Buffer) {
        if (bytes >= maxBytes) {
            truncated = true
            return
        }
        const remaining = maxBytes - bytes
        if (chunk.length > remaining) {
            chunks.push(chunk.subarray(0, remaining))
            bytes = maxBytes
            truncated = true
            return
        }
        chunks.push(chunk)
        bytes += chunk.length
    }

    return {
        push,
        /** Report whether any bytes were dropped past the configured cap. */
        isTruncated: () => truncated,
        /** Decode collected bytes cleanly as UTF-8 text. */
        text: () => Buffer.concat(chunks, bytes).toString('utf8'),
    }
}

/** Parse Docker's comma-separated `k=v,k2=v2` label format into a record. */
function parseLabelString(raw: string): Record<string, string> {
    if (!raw.trim()) {
        return {}
    }
    const entries = raw
        .split(',')
        .map((part) => [part, part.indexOf('=')] as const)
        .filter(([, index]) => index > 0)
        .map(([part, index]) => [part.slice(0, index), part.slice(index + 1)] as const)
    return Object.fromEntries(entries)
}

/** Parse tab-delimited `docker ps` output lines into structured container summaries. */
function parseListedContainers(stdout: string): ListedContainer[] {
    return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => {
            const [id = '', state = '', rawLabels = ''] = line.split('\t')
            return { id, state, labels: parseLabelString(rawLabels) }
        })
        .filter((item) => item.id.length > 0)
}

/** Run one short-lived docker CLI command with shell disabled and return trimmed stdout. */
function runDockerCli(
    bin: string,
    args: readonly string[],
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        execFile(
            bin,
            [...args],
            {
                shell: false,
                windowsHide: true,
                encoding: 'utf8',
                timeout: options.timeoutMs ?? 15_000,
                maxBuffer: 4 * 1024 * 1024,
                signal: options.signal,
                env: dockerEnv(),
            },
            (error, stdout, stderr) => {
                if (error) {
                    const detail = stderr?.trim() || error.message
                    reject(runtimeError('SANDBOX_DOCKER', detail))
                    return
                }
                resolve(stdout.trim())
            },
        )
    })
}

/** Spawn `docker exec` with streaming stdin, bounded stdout/stderr, timeout and abort handling. */
function spawnDockerExec(bin: string, options: DockerExecOptions): Promise<DockerExecResult> {
    return new Promise<DockerExecResult>((resolve, reject) => {
        if (options.signal.aborted) {
            resolve({
                exitCode: null,
                stdout: '',
                stderr: '',
                timedOut: false,
                truncated: false,
                aborted: true,
            })
            return
        }
        const child = spawn(bin, [...options.args], {
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
            env: dockerEnv(),
        })
        const out = createBoundedBuffer(options.maxOutputBytes)
        const err = createBoundedBuffer(options.maxOutputBytes)
        let timedOut = false
        let aborted = false
        let settled = false

        /** Detach timers and signal listeners before settling the exec promise. */
        function finish(result: DockerExecResult) {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            options.signal.removeEventListener('abort', onAbort)
            resolve(result)
        }

        /** Terminate the local docker exec client process when cancelled. */
        function onAbort() {
            aborted = true
            child.kill('SIGKILL')
        }

        const timer = setTimeout(() => {
            timedOut = true
            child.kill('SIGKILL')
        }, options.timeoutMs)
        timer.unref()

        options.signal.addEventListener('abort', onAbort, { once: true })
        child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
        child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
        child.stdin.on('error', () => undefined)
        child.stdin.end(options.stdin, 'utf8')
        child.on('error', (error) => {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            options.signal.removeEventListener('abort', onAbort)
            reject(runtimeError('SANDBOX_DOCKER', error.message))
        })
        child.on('close', (code) => {
            finish({
                exitCode: code,
                stdout: out.text(),
                stderr: err.text(),
                timedOut,
                truncated: out.isTruncated() || err.isTruncated(),
                aborted,
            })
        })
    })
}

/** Create the default DockerClient backed by the local `docker` CLI executable. */
export function createDockerCliClient(bin = 'docker'): DockerClient {
    return {
        /** Probe Docker Engine availability with a fast version check. */
        ping: async (signal) => {
            await runDockerCli(bin, ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 10_000, signal })
        },
        /** Create a hardened container and return its container ID. */
        create: (args, signal) => runDockerCli(bin, args, { timeoutMs: 30_000, signal }),
        /** Start a previously created container. */
        start: async (containerId, signal) => {
            await runDockerCli(bin, ['start', containerId], { timeoutMs: 15_000, signal })
        },
        /** Execute a command inside the container with bounded capture and abort handling. */
        exec: (options) => spawnDockerExec(bin, options),
        /** Kill all processes inside the container with the given signal. */
        kill: async (containerId, signal = 'SIGKILL', timeoutMs = 10_000) => {
            await runDockerCli(bin, ['kill', '--signal', signal, containerId], { timeoutMs })
        },
        /** Remove a container, optionally forcing removal while running. */
        remove: async (containerId, force = true, timeoutMs = 15_000) => {
            const args = force ? ['rm', '-f', containerId] : ['rm', containerId]
            await runDockerCli(bin, args, { timeoutMs })
        },
        /** Count live processes reported by `docker top` (excluding header line). */
        countProcesses: async (containerId, timeoutMs = 5_000) => {
            const output = await runDockerCli(bin, ['top', containerId, '-o', 'pid'], { timeoutMs })
            const lines = output.split(/\r?\n/).filter((line) => line.trim().length > 0)
            return Math.max(0, lines.length - 1)
        },
        /** Query Docker for whether a container is currently running. */
        inspectRunning: async (containerId, timeoutMs = 5_000) => {
            try {
                const state = await runDockerCli(
                    bin,
                    ['inspect', '--format', '{{.State.Running}}', containerId],
                    {
                        timeoutMs,
                    },
                )
                return state === 'true'
            } catch {
                return false
            }
        },
        /** List managed containers matching every supplied label key/value pair. */
        listByLabels: async (labels, timeoutMs = 10_000) => {
            const output = await runDockerCli(bin, buildLabelFilterArgs(labels), { timeoutMs })
            return parseListedContainers(output)
        },
    }
}
