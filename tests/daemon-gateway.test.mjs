import assert from 'node:assert/strict'
import process from 'node:process'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import WebSocket from 'ws'
import { createDaemon, initializeHome, loadDaemonConfig } from 'mixia-daemon'
import { RPC_ERRORS } from 'mixia-rpc'
import { noopDockerClient, temporaryDirectory } from './fixture.mjs'

const { AbortController, AbortSignal, fetch } = globalThis

const fakeCoreEntry = fileURLToPath(new URL('./fixtures/fake-core.mjs', import.meta.url))
const kernelFixture = new URL('./fixtures/kernel.mjs', import.meta.url)
const workerFixture = new URL('./fixtures/worker.mjs', import.meta.url)

/** Open an authenticated WebSocket client and return helpers for JSON-RPC frames. */
function connectWs(url, headers = {}) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(url, { headers })
        const messages = []
        const waiters = []

        /** Resolve any waiter whose predicate accepts the newly received message. */
        function ingest(raw) {
            const parsed = JSON.parse(raw.toString('utf8'))
            messages.push(parsed)
            const idx = waiters.findIndex((entry) => entry.predicate(parsed))
            if (idx >= 0) {
                waiters.splice(idx, 1)[0].resolve(parsed)
            }
        }

        ws.on('message', ingest)
        ws.once('open', () => {
            resolve({
                ws,
                messages,
                /** Send one JSON-RPC 2.0 payload object. */
                send: (payload) => ws.send(JSON.stringify(payload)),
                /** Wait for the first existing or future message accepted by predicate. */
                next: (predicate) => {
                    const existing = messages.find(predicate)
                    if (existing) {
                        return Promise.resolve(existing)
                    }
                    return new Promise((res) => waiters.push({ predicate, resolve: res }))
                },
                /** Close the WebSocket connection cleanly. */
                close: () =>
                    new Promise((res) => {
                        if (ws.readyState === WebSocket.CLOSED) {
                            res()
                            return
                        }
                        ws.once('close', () => res())
                        ws.close()
                    }),
            })
        })
        ws.once('error', reject)
    })
}

test('gateway enforces remote-bind safety, bearer auth, single-use WS tickets and multi-client isolation', async (t) => {
    const dir = temporaryDirectory(t)
    await initializeHome(dir, { host: '127.0.0.1', port: 0, coreEntry: fakeCoreEntry })

    await assert.rejects(() => loadDaemonConfig(dir, { host: '0.0.0.0', allowRemote: false }), /allow_remote/)

    const daemon = await createDaemon({ directory: dir, port: 0, dockerClient: noopDockerClient() })
    const bound = await daemon.start()
    t.after(() => daemon.close(500))

    const token = daemon.config.token
    const authHeader = { Authorization: `Bearer ${token}` }

    const health = await fetch(`${bound.url}/healthz`)
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { status: 'ok' })

    const unauth = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'daemon.status' }),
    })
    assert.equal(unauth.status, 401)

    const statusRes = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 's1', method: 'daemon.status' }),
    })
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(statusJson.result.state, 'ready')

    const notifyRes = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'server.heartbeat' }),
    })
    assert.equal(notifyRes.status, 204)

    const batchRes = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify([
            { jsonrpc: '2.0', id: 1, method: 'daemon.version.list' },
            { jsonrpc: '2.0', id: 2, method: 'server.drain' },
        ]),
    })
    const batchJson = await batchRes.json()
    assert.equal(batchJson[0].result.active, 'local')
    assert.equal(batchJson[1].error.code, RPC_ERRORS.DENIED)

    const ticketRes = await fetch(`${bound.url}/v1/ws-ticket`, { method: 'POST', headers: authHeader })
    assert.equal(ticketRes.status, 200)
    const { ticket } = await ticketRes.json()

    const wsUrl = bound.url.replace(/^http/, 'ws') + '/v1/ws'
    const clientA = await connectWs(`${wsUrl}?ticket=${ticket}`)
    t.after(() => clientA.close())

    await assert.rejects(() => connectWs(`${wsUrl}?ticket=${ticket}`), /401/)

    const clientB = await connectWs(wsUrl, authHeader)
    t.after(() => clientB.close())

    clientA.send({ jsonrpc: '2.0', id: 1, method: 'test.slow', params: { ms: 40, tag: 'A' } })
    clientB.send({ jsonrpc: '2.0', id: 1, method: 'test.slow', params: { ms: 10, tag: 'B' } })
    const [replyA, replyB] = await Promise.all([
        clientA.next((m) => m.id === 1),
        clientB.next((m) => m.id === 1),
    ])
    assert.equal(replyA.result.tag, 'A')
    assert.equal(replyB.result.tag, 'B')

    clientB.send({
        jsonrpc: '2.0',
        id: 'sub',
        method: 'daemon.event.subscribe',
        params: { channels: ['daemon'] },
    })
    await clientB.next((m) => m.id === 'sub')

    clientA.send({
        jsonrpc: '2.0',
        id: 'k1',
        method: 'kernel.start',
        params: { prompt: 'hi', workspace_id: 'ws' },
    })
    const runtimeEvent = await clientA.next(
        (m) => m.method === 'runtime.event' && m.params?.type === 'task_created',
    )
    assert.equal(runtimeEvent.params.workspace_id, 'ws')
    assert.equal(
        clientB.messages.some((m) => m.method === 'runtime.event'),
        false,
    )

    await clientA.close()
    assert.equal(daemon.supervisor.status().state, 'ready')

    const abortController = new AbortController()
    const slowFetch = fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'abort-1', method: 'test.slow', params: { ms: 5_000 } }),
        signal: abortController.signal,
    }).catch(() => undefined)
    await delay(80)
    abortController.abort()
    await slowFetch
    await delay(100)
    const infoAfterAbort = await daemon.supervisor.callCore('test.info')
    assert.ok(infoAfterAbort.cancelled >= 1)
})

test('mixia-daemon directly hosts core and manages kernel and reusable worker processes end-to-end', async (t) => {
    const dir = temporaryDirectory(t)
    await initializeHome(dir, { host: '127.0.0.1', port: 0 })

    const daemon = await createDaemon({
        directory: dir,
        port: 0,
        kernelEntry: kernelFixture,
        workerEntry: workerFixture,
        dockerClient: noopDockerClient(),
    })
    const bound = await daemon.start()
    t.after(() => daemon.close(2_000))

    const headers = {
        Authorization: `Bearer ${daemon.config.token}`,
        'Content-Type': 'application/json',
    }
    const res = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify([
            { jsonrpc: '2.0', id: 1, method: 'server.heartbeat' },
            { jsonrpc: '2.0', id: 2, method: 'workspace.list' },
            { jsonrpc: '2.0', id: 3, method: 'daemon.status' },
        ]),
    })
    assert.equal(res.status, 200)
    const replies = await res.json()
    assert.equal(replies[0].result.status, 'ok')
    assert.deepEqual(replies[1].result, ['default'])
    assert.equal(replies[2].result.state, 'ready')
    assert.equal(replies[2].result.mode, 'direct')
    assert.equal(replies[2].result.core_pid, process.pid)
    assert.equal(replies[2].result.running_version, 'local')
    assert.deepEqual(replies[2].result.processes.kernels, [])
    assert.deepEqual(replies[2].result.processes.workers, [])

    const startRes = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 4,
            method: 'kernel.start',
            params: { prompt: 'reuse-check', abilities: ['fs.read.workspace'] },
        }),
    })
    const { result: started } = await startRes.json()
    const waitRes = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 5,
            method: 'task.wait',
            params: { tid: started.tid },
        }),
    })
    const { result: outcome } = await waitRes.json()
    assert.equal(outcome.status, 'accepted')
    const report = JSON.parse(outcome.deliverable.summary)
    assert.notEqual(report.kernelPid, process.pid)
    assert.equal(report.first.pid, report.second.pid)
    assert.equal(report.second.leakedSecretA, false)
    assert.equal(report.second.denied, 'DENIED')

    const afterStatus = daemon.supervisor.status()
    assert.equal(afterStatus.processes.workers.length, 1)
    assert.equal(afterStatus.processes.workers[0].pid, report.first.pid)
    assert.equal(afterStatus.processes.workers[0].busy, false)
    assert.equal(afterStatus.processes.workers[0].tid, null)

    await assert.rejects(
        () => daemon.supervisor.callCore('workspace.list', {}, { signal: AbortSignal.abort() }),
        { code: 'CANCELLED' },
    )
})
