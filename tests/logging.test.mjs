import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { URL } from 'node:url'
import {
    createDaemon,
    createLogStore,
    DEFAULT_LOG_MAX_FILE_BYTES,
    DEFAULT_LOG_MAX_FILES,
    initializeHome,
    loadDaemonConfig,
    readLogEntries,
} from 'mixia-daemon'
import { parseDaemonOptions } from '../packages/apps/mixia-daemon/dist/startup/arguments.js'
import { noopDockerClient, temporaryDirectory } from './fixture.mjs'

const { fetch } = globalThis
const kernelFixture = new URL('./fixtures/kernel.mjs', import.meta.url)
const workerFixture = new URL('./fixtures/worker.mjs', import.meta.url)

test('logging defaults enforce 10 MiB / 3 versions and rotation removes the oldest on the 4th file', async (t) => {
    assert.equal(DEFAULT_LOG_MAX_FILE_BYTES, 10 * 1024 * 1024)
    assert.equal(DEFAULT_LOG_MAX_FILES, 3)

    const dir = temporaryDirectory(t)
    await initializeHome(dir)
    const loaded = await loadDaemonConfig(dir)
    assert.deepEqual(loaded.logging, {
        level: 'info',
        max_file_bytes: 10 * 1024 * 1024,
        max_files: 3,
    })
    assert.deepEqual((await readdir(loaded.paths.logsDir)).sort(), ['daemon', 'kernels', 'workers'])

    const store = createLogStore(loaded.paths.logsDir, {
        level: 'info',
        max_file_bytes: 512,
        max_files: 3,
    })
    const payload = 'x'.repeat(220)
    for (let index = 0; index < 12; index++) {
        store.daemon('info', 'rotation-test', `entry-${index} ${payload}`, { data: { index } })
    }
    store.daemon('debug', 'rotation-test', 'filtered-debug-line')
    await store.flush()

    const files = (await readdir(join(loaded.paths.logsDir, 'daemon'))).sort()
    assert.deepEqual(files, ['daemon.log', 'daemon.log.1', 'daemon.log.2'])

    const { entries } = await readLogEntries(loaded.paths.logsDir, { category: 'daemon', limit: 50 })
    assert.equal(
        entries.some((entry) => entry.message === 'filtered-debug-line'),
        false,
    )
    assert.equal(
        entries.some((entry) => entry.data?.index === 0),
        false,
    )
    assert.equal(entries.at(-1)?.data?.index, 11)
    assert.ok(entries.length >= 3 && entries.length < 12)
})

test('log store redacts bearer tokens, API keys and private fields before writing to disk', async (t) => {
    const logsDir = join(temporaryDirectory(t), 'logs')
    const store = createLogStore(logsDir, { level: 'debug', max_file_bytes: 1024 * 1024, max_files: 3 })
    store.daemon('warn', 'auth', 'Rejected Bearer secret-bearer-value and sk-abcdef1234567890', {
        data: {
            api_key: 'top-secret-key',
            authorization: 'Bearer another-secret',
            prompt: 'private-user-prompt',
            safe: 'visible',
        },
    })
    await store.flush()

    const raw = await readFile(join(logsDir, 'daemon', 'daemon.log'), 'utf8')
    assert.equal(raw.includes('secret-bearer-value'), false)
    assert.equal(raw.includes('sk-abcdef1234567890'), false)
    assert.equal(raw.includes('top-secret-key'), false)
    assert.equal(raw.includes('another-secret'), false)
    assert.equal(raw.includes('private-user-prompt'), false)
    assert.ok(raw.includes('[REDACTED]'))

    const { entries } = await store.read({ category: 'daemon' })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].data.safe, 'visible')
    assert.equal(entries[0].data.api_key, '[REDACTED]')
})

test('daemon stores daemon, kernel and worker logs by category and serves daemon.log.read', async (t) => {
    assert.deepEqual(parseDaemonOptions(['logs', '-p', 'home', '-c', 'workers', '-l', 'warn', '-n', '25']), {
        command: 'logs',
        path: 'home',
        detach: false,
        category: 'workers',
        level: 'warn',
        limit: 25,
    })
    assert.throws(() => parseDaemonOptions(['status', '--category', 'daemon']), /only valid with logs/)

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
    const unauth = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'daemon.status' }),
    })
    assert.equal(unauth.status, 401)

    const startRes = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'kernel.start',
            params: { prompt: 'log-check', abilities: [] },
        }),
    })
    const { result: started } = await startRes.json()
    const waitRes = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'task.wait',
            params: { tid: started.tid },
        }),
    })
    assert.equal((await waitRes.json()).result.status, 'accepted')

    const readRes = await fetch(`${bound.url}/v1/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify([
            { jsonrpc: '2.0', id: 10, method: 'daemon.log.read', params: { category: 'daemon', limit: 50 } },
            { jsonrpc: '2.0', id: 11, method: 'daemon.log.read', params: { category: 'kernels', limit: 50 } },
            { jsonrpc: '2.0', id: 12, method: 'daemon.log.read', params: { category: 'workers', limit: 50 } },
        ]),
    })
    const [daemonLogs, kernelLogs, workerLogs] = (await readRes.json()).map((reply) => reply.result.entries)

    assert.ok(daemonLogs.some((entry) => entry.source === 'gateway.http' && entry.code === 'DENIED'))
    assert.ok(daemonLogs.some((entry) => entry.source === 'supervisor'))
    assert.ok(kernelLogs.some((entry) => entry.source === 'kernel' && entry.tid === started.tid))
    assert.ok(
        kernelLogs.some(
            (entry) =>
                entry.source === 'kernel.stderr' &&
                entry.message.includes('child-stderr-marker') &&
                !entry.message.includes('leaked-secret-token'),
        ),
    )
    assert.ok(workerLogs.some((entry) => entry.source === 'worker' && entry.kernel_tid === started.tid))
    assert.ok(
        workerLogs.some(
            (entry) =>
                entry.source === 'worker.stderr' &&
                entry.message.includes('worker-stderr-marker') &&
                !entry.message.includes('sk-secretkey1234567890'),
        ),
    )

    assert.ok((await readdir(join(dir, 'logs', 'daemon'))).includes('daemon.log'))
    assert.ok((await readdir(join(dir, 'logs', 'kernels'))).includes('kernels.log'))
    assert.ok((await readdir(join(dir, 'logs', 'workers'))).includes('workers.log'))
})

test('log store reports write failures, heals deleted directories and reads multi-chunk UTF-8 logs', async (t) => {
    const logsDir = join(temporaryDirectory(t), 'logs')
    const store = createLogStore(logsDir, { level: 'info', max_file_bytes: 512 * 1024, max_files: 3 })

    store.daemon('info', 'heal', 'before-delete')
    await store.flush()
    assert.equal(store.stats().failed_writes, 0)

    await rm(join(logsDir, 'daemon'), { recursive: true, force: true })
    store.daemon('info', 'heal', 'after-delete')
    await store.flush()
    assert.equal(store.stats().failed_writes, 0)

    const blocker = join(logsDir, 'workers', 'workers.log')
    await mkdir(blocker, { recursive: true })
    store.write({
        time: Date.now(),
        level: 'error',
        category: 'workers',
        source: 'worker',
        message: 'blocked-by-directory',
    })
    await store.flush()
    assert.equal(store.stats().failed_writes, 1)
    assert.equal(typeof store.stats().last_error, 'string')
    await rm(blocker, { recursive: true, force: true })

    const utf8Filler = '日志🚀'.repeat(40)
    const baseTime = Date.now() + 1_000
    for (let index = 0; index < 320; index++) {
        store.daemon('info', 'chunk-test', `msg-${index} ${utf8Filler}`, {
            time: baseTime + index,
            data: { index },
        })
    }
    await store.flush()

    const page = await readLogEntries(logsDir, { category: 'daemon', source: 'chunk-test', limit: 25 })
    assert.equal(page.truncated, true)
    assert.equal(page.entries.length, 25)
    assert.equal(page.entries[0].data.index, 295)
    assert.equal(page.entries.at(-1).data.index, 319)
    assert.ok(page.entries[0].message.includes('日志🚀'))
})
