import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { uuid } from 'mixia-core'

/** Create an isolated temporary directory and remove it when the test finishes. */
export function temporaryDirectory(t) {
    const path = mkdtempSync(join(tmpdir(), 'mixia-'))
    t.after(() => rmSync(path, { recursive: true, force: true }))
    return path
}

/** Return a minimal healthy DockerClient stub for daemon tests not exercising containers. */
export function noopDockerClient() {
    return {
        /** Report a reachable Docker Engine. */
        ping: async () => undefined,
        /** Unused CLI create stub. */
        create: async () => 'ctr-noop',
        /** Unused socket create stub. */
        createFromSpec: async () => 'ctr-noop',
        /** Unused start stub. */
        start: async () => undefined,
        /** Unused exec stub. */
        exec: async () => ({
            exitCode: 0,
            stdout: '',
            stderr: '',
            timedOut: false,
            truncated: false,
            aborted: false,
        }),
        /** Unused kill stub. */
        kill: async () => undefined,
        /** Unused remove stub. */
        remove: async () => undefined,
        /** Report healthy baseline process count. */
        countProcesses: async () => 2,
        /** Report running container state. */
        inspectRunning: async () => true,
        /** Return zero orphaned containers. */
        listByLabels: async () => [],
    }
}

/** Start a minimal local Docker Engine socket mock for detached daemon CLI tests. */
export async function startMockDockerSocket(t) {
    const dir = temporaryDirectory(t)
    const socketPath =
        process.platform === 'win32' ? `\\\\.\\pipe\\mixia-docker-${uuid()}` : join(dir, 'docker.sock')
    const server = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/_ping') {
            res.writeHead(200)
            res.end('OK')
            return
        }
        if (req.method === 'GET' && req.url?.startsWith('/containers/json')) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end('[]')
            return
        }
        res.writeHead(404)
        res.end('not found')
    })
    await new Promise((resolve) => server.listen(socketPath, resolve))
    t.after(() => new Promise((resolve) => server.close(resolve)))
    return socketPath
}
