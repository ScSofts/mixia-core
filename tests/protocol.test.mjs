import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import { createRuntime } from 'mixia-core'
import { z } from 'zod'
import { cli } from '../packages/apps/mixia-cli/dist/cli.js'
import { createApi } from '../packages/apps/mixia-cli/dist/api/index.js'
import { createReceiver } from '../packages/apps/mixia-cli/dist/protocol/requests.js'
import { encode, RPC_ERRORS } from '../packages/apps/mixia-cli/dist/protocol/messages.js'
import { temporaryDirectory } from './fixture.mjs'

/** Collect decoded JSON-RPC lines emitted by the protocol receiver. */
async function collectSession(t) {
    const runtime = await createRuntime({ directory: temporaryDirectory(t) })
    const api = await createApi(runtime, 'work')
    const sent = []
    /** Validate wire encoding and store the parsed payload for assertions. */
    const send = (message) => sent.push(JSON.parse(encode(message)))
    const receiver = createReceiver(api, send)
    return { receiver, sent }
}

/** Collect newline-delimited JSON-RPC messages written to a PassThrough output stream. */
function createReader(output) {
    const messages = []
    const waiters = []
    let buffer = ''

    /** Wake any waiter whose predicate matches the newly arrived message. */
    function notify(message) {
        const index = waiters.findIndex((entry) => entry.match(message))
        if (index >= 0) {
            waiters.splice(index, 1)[0].resolve(message)
        }
    }

    /** Parse one completed stdout line and record it for later lookups. */
    function ingest(line) {
        if (!line.trim()) {
            return
        }
        const message = JSON.parse(line)
        messages.push(message)
        notify(message)
    }

    output.on('data', (chunk) => {
        buffer += chunk.toString('utf8')
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        lines.forEach(ingest)
    })

    /** Resolve with the first existing or future message matching the predicate. */
    function next(match) {
        const existing = messages.find(match)
        if (existing) {
            return Promise.resolve(existing)
        }
        return new Promise((resolve) => waiters.push({ match, resolve }))
    }

    return { messages, next }
}

test('JSON-RPC 2.0 envelopes, heartbeat, notifications, batches and error codes', async (t) => {
    const { receiver, sent } = await collectSession(t)

    receiver.receive('{"jsonrpc":"2.0","id":"hb-1","method":"server.heartbeat"}')
    const heartbeat = sent.pop()
    assert.equal(heartbeat.jsonrpc, '2.0')
    assert.equal(heartbeat.id, 'hb-1')
    assert.equal(heartbeat.result.status, 'ok')
    assert.equal(heartbeat.result.active_tasks, 0)
    assert.equal(heartbeat.result.pending_permissions, 0)
    assert(heartbeat.result.time > 0 && heartbeat.result.uptime_ms >= 0)

    receiver.receive('{"jsonrpc":"2.0","id":null,"method":"workspace.list"}')
    assert.deepEqual(sent.pop(), { jsonrpc: '2.0', result: ['work'], id: null })

    receiver.receive('{"jsonrpc":"2.0","method":"workspace.create","params":{"workspace_id":"notify-ws"}}')
    receiver.receive('{"jsonrpc":"2.0","method":"unknown.method"}')
    receiver.receive('[{"jsonrpc":"2.0","method":"server.heartbeat"}]')
    assert.equal(sent.length, 0)
    await receiver.settle()
    assert.equal(sent.length, 0)

    receiver.receive(
        JSON.stringify([
            { jsonrpc: '2.0', id: 1, method: 'workspace.list' },
            { jsonrpc: '2.0', method: 'server.heartbeat' },
            { jsonrpc: '2.0', id: 2, method: 'unknown.method' },
        ]),
    )
    const batch = sent.pop()
    assert.equal(batch.length, 2)
    assert.deepEqual(batch[0], { jsonrpc: '2.0', result: ['work', 'notify-ws'], id: 1 })
    assert.equal(batch[1].error.code, RPC_ERRORS.METHOD_NOT_FOUND)
    assert.equal(batch[1].error.data.code, 'UNKNOWN_METHOD')
    assert.equal(batch[1].id, 2)

    receiver.receive('{bad json')
    assert.equal(sent.pop().error.code, RPC_ERRORS.PARSE_ERROR)

    receiver.receive('[]')
    assert.equal(sent.pop().error.code, RPC_ERRORS.INVALID_REQUEST)

    receiver.receive('{"v":1,"id":3,"method":"server.heartbeat"}')
    const badVersion = sent.pop()
    assert.equal(badVersion.error.code, RPC_ERRORS.INVALID_REQUEST)
    assert.equal(badVersion.id, 3)

    receiver.receive('{"jsonrpc":"2.0","id":1.5,"method":"server.heartbeat"}')
    const badId = sent.pop()
    assert.equal(badId.error.code, RPC_ERRORS.INVALID_REQUEST)
    assert.equal(badId.id, null)

    receiver.receive('{"jsonrpc":"2.0","id":4,"method":"server.heartbeat","params":[1]}')
    const arrayParams = sent.pop()
    assert.equal(arrayParams.error.code, RPC_ERRORS.INVALID_PARAMS)
    assert.equal(arrayParams.id, 4)

    receiver.receive('{"jsonrpc":"2.0","id":5,"method":"server.heartbeat","params":{"extra":true}}')
    assert.equal(sent.pop().error.code, RPC_ERRORS.INVALID_PARAMS)

    await receiver.settle()
})

test('cli streams runtime.event notifications and serves concurrent heartbeat during task.wait', async (t) => {
    const deliverable = { summary: 'done', artifacts: [], verification: [], remaining_issues: [] }
    const runtime = await createRuntime({
        directory: temporaryDirectory(t),
        /** Request a user-approved ability on round 1, then submit the deliverable. */
        executor: async ({ task }) => {
            if (task.rounds === 1) {
                return {
                    calls: [
                        {
                            name: 'ability-require',
                            args: { abilities: ['probe.read'], reason: 'need probe' },
                        },
                    ],
                }
            }
            return { deliverable }
        },
    })
    runtime.catalog.register({
        id: 'probe',
        description: 'Probe ability pack',
        abilities: [{ id: 'probe.read', description: 'Read probe' }],
        tools: [
            {
                name: 'probe.read',
                description: 'Read probe',
                parameters: z.strictObject({}),
                grants: [['probe.read']],
                /** Require probe.read permission. */
                requires: () => ['probe.read'],
                /** Return a constant test payload. */
                execute: () => 'ok',
            },
        ],
    })

    const input = new PassThrough()
    const output = new PassThrough()
    const reader = createReader(output)
    const server = cli(runtime, 'work', input, output)

    /** Write one JSON-RPC 2.0 request object to the server stdin stream. */
    const send = (payload) => input.write(JSON.stringify(payload) + '\n')

    send({ jsonrpc: '2.0', id: 'start', method: 'kernel.start', params: { prompt: 'run', abilities: [] } })
    const started = await reader.next((m) => m.id === 'start')
    const { tid } = started.result

    send({ jsonrpc: '2.0', id: 'wait-1', method: 'task.wait', params: { tid } })
    const requested = await reader.next(
        (m) => m.method === 'runtime.event' && m.params?.type === 'ability_requested',
    )
    assert.equal(requested.jsonrpc, '2.0')
    assert.equal('id' in requested, false)

    send({ jsonrpc: '2.0', id: 'hb-live', method: 'server.heartbeat' })
    const live = await reader.next((m) => m.id === 'hb-live')
    assert.equal(live.result.status, 'ok')
    assert.equal(live.result.active_tasks, 1)
    assert.equal(live.result.pending_permissions, 1)

    send({ jsonrpc: '2.0', id: 'wait-1', method: 'server.heartbeat' })
    const dup = await reader.next((m) => m.id === null && m.error?.data?.code === 'DUPLICATE_ID')
    assert.equal(dup.error.code, RPC_ERRORS.DUPLICATE_ID)

    send({
        jsonrpc: '2.0',
        id: 'approve',
        method: 'permission.request.decide',
        params: { request_id: requested.params.request_id, approve: true },
    })
    const decided = await reader.next((m) => m.id === 'approve')
    assert.equal(decided.result, null)

    const finished = await reader.next((m) => m.id === 'wait-1')
    assert.equal(finished.result.status, 'accepted')

    input.end()
    await server
})
