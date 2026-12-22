import { request as httpRequest, type IncomingMessage } from 'node:http'
import { createConnection, type Socket } from 'node:net'
import { runtimeError } from 'mixia-core'
import type { DockerExecOptions } from './client.js'
import { createBoundedBuffer, createDockerStreamDemuxer } from './mux.js'

/** Low-level HTTP request parameters sent over the local Docker Engine Unix socket. */
export interface SocketRequestOptions {
    readonly method: string
    readonly path: string
    readonly body?: unknown
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
}

/** Raw status and UTF-8 body returned by one Docker Engine HTTP response. */
export interface SocketResponse {
    readonly status: number
    readonly body: string
}

/** Streamed output summary returned by a hijacked Docker exec invocation. */
export interface HijackedExecStream {
    readonly stdout: string
    readonly stderr: string
    readonly timedOut: boolean
    readonly truncated: boolean
    readonly aborted: boolean
}

/** Extract a concise Docker Engine error message from JSON or plain-text HTTP bodies. */
export function parseDockerError(status: number, body: string): string {
    const trimmed = body.trim()
    if (!trimmed) {
        return `Docker Engine returned HTTP ${status}`
    }
    try {
        const parsed = JSON.parse(trimmed) as { message?: unknown }
        if (typeof parsed.message === 'string' && parsed.message.trim().length > 0) {
            return parsed.message.trim()
        }
    } catch {
        // Fall back to the raw text body below.
    }
    return trimmed
}

/** Collect a short-lived HTTP response body from the local Docker Engine socket. */
function readResponse(res: IncomingMessage): Promise<SocketResponse> {
    return new Promise<SocketResponse>((resolve, reject) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
            resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString('utf8') })
        })
        res.on('error', reject)
    })
}

/** Send one JSON or empty HTTP request directly over the Docker Engine Unix socket. */
export function requestDockerSocket(
    socketPath: string,
    options: SocketRequestOptions,
): Promise<SocketResponse> {
    return new Promise<SocketResponse>((resolve, reject) => {
        const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
        const headers: Record<string, string | number> = { Host: 'localhost' }
        if (payload !== undefined) {
            headers['Content-Type'] = 'application/json'
            headers['Content-Length'] = Buffer.byteLength(payload, 'utf8')
        }
        const req = httpRequest(
            {
                socketPath,
                method: options.method,
                path: options.path,
                headers,
                signal: options.signal,
            },
            (res) => {
                void readResponse(res).then(resolve, reject)
            },
        )
        req.setTimeout(options.timeoutMs ?? 15_000, () => {
            req.destroy(runtimeError('SANDBOX_DOCKER', `Docker socket request timed out: ${options.path}`))
        })
        req.on('error', (error) => {
            reject(runtimeError('SANDBOX_DOCKER', error.message))
        })
        if (payload !== undefined) {
            req.write(payload, 'utf8')
        }
        req.end()
    })
}

/** Execute one Docker Engine JSON API request and validate its HTTP status code. */
export async function callDockerJson<T>(
    socketPath: string,
    options: SocketRequestOptions,
    allowedStatuses: readonly number[] = [200, 201, 204],
): Promise<T> {
    const res = await requestDockerSocket(socketPath, options)
    if (!allowedStatuses.includes(res.status)) {
        throw runtimeError('SANDBOX_DOCKER', parseDockerError(res.status, res.body))
    }
    if (!res.body.trim()) {
        return undefined as T
    }
    return JSON.parse(res.body) as T
}

/** Stream stdin into an upgraded Docker exec TCP hijack and demux bounded stdout/stderr. */
export function runHijackedExec(
    socketPath: string,
    execId: string,
    options: DockerExecOptions,
): Promise<HijackedExecStream> {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ Detach: false, Tty: false })
        const out = createBoundedBuffer(options.maxOutputBytes)
        const err = createBoundedBuffer(options.maxOutputBytes)
        const demux = createDockerStreamDemuxer(out, err)
        let timedOut = false
        let aborted = false
        let settled = false
        let activeSocket: Socket | undefined

        /** Release timers/listeners and settle the exec stream result once. */
        function finish() {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            options.signal.removeEventListener('abort', onAbort)
            demux.end()
            resolve({
                stdout: out.text(),
                stderr: err.text(),
                timedOut,
                truncated: out.isTruncated() || err.isTruncated(),
                aborted,
            })
        }

        /** Reject once on transport errors before hijack settlement. */
        function fail(error: Error) {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            options.signal.removeEventListener('abort', onAbort)
            reject(runtimeError('SANDBOX_DOCKER', error.message))
        }

        /** Destroy the hijacked socket when cancelled by AbortSignal. */
        function onAbort() {
            aborted = true
            activeSocket?.destroy()
            req.destroy()
            finish()
        }

        const timer = setTimeout(() => {
            timedOut = true
            activeSocket?.destroy()
            req.destroy()
            finish()
        }, options.timeoutMs)
        timer.unref()

        options.signal.addEventListener('abort', onAbort, { once: true })
        const req = httpRequest({
            socketPath,
            /** Open a half-open Unix socket so closing stdin preserves Docker's stdout/stderr stream. */
            createConnection: () => createConnection({ path: socketPath, allowHalfOpen: true }),
            method: 'POST',
            path: `/exec/${encodeURIComponent(execId)}/start`,
            headers: {
                Host: 'localhost',
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body, 'utf8'),
                Connection: 'Upgrade',
                Upgrade: 'tcp',
            },
        })

        req.on('upgrade', (_res, socket, head) => {
            activeSocket = socket
            if (head.length > 0) {
                demux.write(head)
            }
            socket.on('data', (chunk: Buffer) => demux.write(chunk))
            socket.on('end', finish)
            socket.on('close', finish)
            socket.on('error', (error) => {
                if (aborted || timedOut) {
                    finish()
                    return
                }
                fail(error)
            })
            socket.end(options.stdin, 'utf8')
        })

        req.on('response', (res) => {
            void readResponse(res).then(
                (response) => fail(new Error(parseDockerError(response.status, response.body))),
                (error) => fail(error instanceof Error ? error : new Error(String(error))),
            )
        })
        req.on('error', (error) => {
            if (aborted || timedOut) {
                finish()
                return
            }
            fail(error)
        })
        req.write(body, 'utf8')
        req.end()
    })
}
