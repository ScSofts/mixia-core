import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { join } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { uuid } from 'mixia-core'
import {
    buildContainerSpec,
    buildCreatePayload,
    createBoundedBuffer,
    createDockerSocketClient,
    createDockerStreamDemuxer,
    defaultSandboxConfig,
} from 'mixia-sandbox'
import { temporaryDirectory } from './fixture.mjs'

/** Build one Docker 8-byte multiplexed attach/exec frame for streamType (1=stdout, 2=stderr). */
function dockerFrame(streamType, text) {
    const payload = Buffer.from(text, 'utf8')
    const header = Buffer.alloc(8)
    header[0] = streamType
    header.writeUInt32BE(payload.length, 4)
    return Buffer.concat([header, payload])
}

/** Handle mocked Docker Engine HTTP endpoints for socket client tests. */
function handleMockDockerHttp(req, res) {
    if (req.method === 'GET' && req.url === '/_ping') {
        res.writeHead(200)
        res.end('OK')
        return
    }
    if (req.method === 'POST' && req.url === '/containers/create') {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ Id: 'live-ctr-1' }))
        return
    }
    if (req.method === 'POST' && req.url === '/containers/live-ctr-1/start') {
        res.writeHead(204)
        res.end()
        return
    }
    if (req.method === 'POST' && req.url === '/containers/live-ctr-1/exec') {
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ Id: 'exec-1' }))
        return
    }
    if (req.method === 'GET' && req.url === '/exec/exec-1/json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ExitCode: 0 }))
        return
    }
    if (req.method === 'GET' && req.url?.startsWith('/containers/live-ctr-1/top')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ Processes: [['1'], ['7']] }))
        return
    }
    if (req.method === 'GET' && req.url === '/containers/live-ctr-1/json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ State: { Running: true } }))
        return
    }
    if (req.method === 'DELETE' && req.url?.startsWith('/containers/live-ctr-1')) {
        res.writeHead(204)
        res.end()
        return
    }
    res.writeHead(404)
    res.end('not found')
}

test('createDockerStreamDemuxer decodes fragmented stdout/stderr frames and enforces byte caps', () => {
    const out = createBoundedBuffer(10)
    const err = createBoundedBuffer(16)
    const demux = createDockerStreamDemuxer(out, err)
    const combined = Buffer.concat([
        dockerFrame(1, 'hello-'),
        dockerFrame(2, 'warn'),
        dockerFrame(1, 'world!'),
    ])
    for (let i = 0; i < combined.length; i += 3) {
        demux.write(combined.subarray(i, i + 3))
    }
    demux.end()
    assert.equal(out.text(), 'hello-worl')
    assert.equal(out.isTruncated(), true)
    assert.equal(err.text(), 'warn')
    assert.equal(err.isTruncated(), false)
})

test('createDockerSocketClient executes full container lifecycle over a local socket', async (t) => {
    const dir = temporaryDirectory(t)
    const socketPath =
        process.platform === 'win32' ? `\\\\.\\pipe\\mixia-sock-${uuid()}` : join(dir, 'docker.sock')
    const server = createServer(handleMockDockerHttp)
    server.on('upgrade', (_req, socket) => {
        socket.write(
            'HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
        )
        const chunks = []
        let replied = false
        /** Emit multiplexed stdout/stderr frames once stdin line is received. */
        function reply() {
            if (replied) {
                return
            }
            replied = true
            const received = Buffer.concat(chunks).toString('utf8').trim()
            socket.write(dockerFrame(1, `echo:${received}\n`))
            socket.write(dockerFrame(2, 'diag\n'))
            socket.end()
        }
        socket.on('data', (chunk) => {
            chunks.push(chunk)
            if (Buffer.concat(chunks).includes('\n')) {
                reply()
            }
        })
        socket.on('end', reply)
    })
    await new Promise((resolve) => server.listen(socketPath, resolve))
    t.after(() => new Promise((resolve) => server.close(resolve)))

    const client = createDockerSocketClient(socketPath)
    await client.ping()
    const id = await client.createFromSpec(
        buildCreatePayload(
            buildContainerSpec({
                owner: { kind: 'worker', slot: 0 },
                assignment: 'a-1',
                workspaceId: 'proj',
                workspaceRoot: '/ws',
                workspaceEpoch: 0,
                toolchain: 'bash',
                policy: defaultSandboxConfig().toolchains.bash,
                user: '65532:65532',
                network: 'none',
                scopes: [],
            }),
            'homehash',
            'inst-1',
        ),
    )
    assert.equal(id, 'live-ctr-1')
    await client.start(id)
    assert.equal(await client.inspectRunning(id), true)
    assert.equal(await client.countProcesses(id), 2)
    const execRes = await client.exec({
        args: ['exec', '-i', '-w', '/workspace', id, 'bash', '-s'],
        containerId: id,
        cwd: '/workspace',
        argv: ['bash', '-s'],
        stdin: 'hi-socket\n',
        timeoutMs: 5_000,
        maxOutputBytes: 4096,
        signal: new globalThis.AbortController().signal,
    })
    assert.equal(execRes.exitCode, 0)
    assert.equal(execRes.stdout, 'echo:hi-socket\n')
    assert.equal(execRes.stderr, 'diag\n')
    await client.remove(id, true)
})
