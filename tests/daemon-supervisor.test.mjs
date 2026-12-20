import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers'
import { fileURLToPath, URL } from 'node:url'
import {
    createRecoveryStore,
    createSupervisor,
    createVersionRegistry,
    initializeHome,
    loadDaemonConfig,
} from 'mixia-daemon'
import { temporaryDirectory } from './fixture.mjs'

const fakeCoreEntry = fileURLToPath(new URL('./fixtures/fake-core.mjs', import.meta.url))

/** Poll a predicate until true or fail after timeoutMs. */
async function waitFor(checkFn, timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !checkFn()) {
        await new Promise((resolve) => setTimeout(resolve, 25))
    }
    if (!checkFn()) {
        throw new Error('Timed out waiting for expected supervisor state')
    }
}

test('initializeHome scaffolds daemon files, isolates secrets and recovers from crashes without auto-replay', async (t) => {
    const dir = temporaryDirectory(t)
    const home = await initializeHome(dir, { coreEntry: fakeCoreEntry })
    const second = await initializeHome(dir, { coreEntry: fakeCoreEntry })
    assert.equal(second.root, home.root)

    await writeFile(
        join(home.daemonDir, 'secrets.env'),
        'OPENAI_API_KEY="sk-test-123"\nMIXIA_CHAT_KEY=chat-secret\n',
        {
            mode: 0o600,
        },
    )
    const loaded = await loadDaemonConfig(dir)
    const registry = await createVersionRegistry(loaded.paths.versionsFile)
    const recovery = await createRecoveryStore(loaded.paths.stateFile)
    const daemonEvents = []

    const supervisor = createSupervisor({
        dataDir: loaded.paths.root,
        config: {
            ...loaded.supervisor,
            heartbeat_interval_ms: 80,
            heartbeat_timeout_ms: 120,
            max_missed_heartbeats: 2,
            restart_base_ms: 50,
            restart_max_ms: 150,
            max_restarts: 4,
            restart_window_ms: 10_000,
            drain_timeout_ms: 1_000,
            kill_grace_ms: 500,
        },
        registry,
        recovery,
        baseEnv: {
            ...process.env,
            OPENAI_API_KEY: 'ignored',
            MIXIA_CHAT_KEY: 'ignored',
            MIXIA_DAEMON_TOKEN: 'super-secret-daemon-token-that-must-not-leak',
        },
        observers: {
            /** Collect daemon lifecycle events for assertions. */
            onDaemonEvent: (event) => daemonEvents.push(event),
        },
    })
    t.after(() => supervisor.stop(500))

    await supervisor.start()
    assert.equal(supervisor.status().state, 'ready')

    const info = await supervisor.callCore('test.info')
    assert.equal(info.openai, null)
    assert.equal(info.chatKey, null)
    assert.equal(info.daemonToken, null)

    const started = await supervisor.callCore('kernel.start', { prompt: 'work', workspace_id: 'site' })
    const initialPid = supervisor.status().core_pid

    await supervisor.callCore('test.crash')
    await waitFor(
        () => supervisor.status().state === 'ready' && supervisor.status().core_pid !== initialPid,
        5_000,
    )

    const recoverable = recovery.list()
    assert.equal(recoverable.length, 1)
    assert.equal(recoverable[0].tid, started.tid)
    assert.equal(recoverable[0].workspace_id, 'site')
    assert.ok(daemonEvents.some((event) => event.type === 'session_interrupted'))

    await supervisor.callCore('session.resume', { tid: started.tid, prompt: 'continue', abilities: [] })
    assert.equal(recovery.list().length, 0)

    const beforeHangPid = supervisor.status().core_pid
    await supervisor.callCore('test.hang_heartbeat')
    await waitFor(
        () => supervisor.status().state === 'ready' && supervisor.status().core_pid !== beforeHangPid,
        5_000,
    )
    assert.deepEqual(recovery.list(), [])
    const reopened = await createRecoveryStore(loaded.paths.stateFile)
    const sessions = await supervisor.callCore('session.list')
    const original = sessions.find((session) => session.tid === started.tid)
    assert.equal(original.status, 'running')
    assert.deepEqual(await reopened.markInterrupted([original], 'startup'), [])
    assert.ok(
        daemonEvents.some(
            (event) => event.type === 'core_crashed' && event.reason?.includes('heartbeat_timeout'),
        ),
    )
})

test('supervisor switches core versions, rolls back broken upgrades and trips circuit breaker on crash loops', async (t) => {
    const dir = temporaryDirectory(t)
    await initializeHome(dir, { coreEntry: fakeCoreEntry })
    const loaded = await loadDaemonConfig(dir)
    const registry = await createVersionRegistry(loaded.paths.versionsFile)
    const recovery = await createRecoveryStore(loaded.paths.stateFile)

    await registry.register({ id: 'v2', entry: fakeCoreEntry, args: ['--tag=fake-v2'], label: 'v2' })
    await registry.register({ id: 'broken', entry: fakeCoreEntry, args: ['--fail-startup'], label: 'broken' })
    await assert.rejects(() => registry.remove('local', 'local'), { code: 'BUSY' })

    const supervisor = createSupervisor({
        dataDir: loaded.paths.root,
        config: {
            ...loaded.supervisor,
            startup_timeout_ms: 1_500,
            heartbeat_interval_ms: 200,
            heartbeat_timeout_ms: 200,
            max_missed_heartbeats: 2,
            restart_base_ms: 30,
            restart_max_ms: 60,
            max_restarts: 1,
            restart_window_ms: 10_000,
            drain_timeout_ms: 500,
            kill_grace_ms: 300,
        },
        registry,
        recovery,
    })
    t.after(() => supervisor.stop(500))

    await supervisor.start()
    assert.equal((await supervisor.callCore('test.info')).tag, 'fake-v1')

    const switched = await supervisor.switchVersion('v2')
    assert.equal(switched.active, 'v2')
    assert.equal(switched.previous, 'local')
    assert.equal(switched.rolled_back, false)
    assert.equal((await supervisor.callCore('test.info')).tag, 'fake-v2')

    await assert.rejects(() => supervisor.switchVersion('broken'), /rolled back to "v2"/)
    assert.equal(supervisor.status().state, 'ready')
    assert.equal(registry.active().id, 'v2')
    assert.equal((await supervisor.callCore('test.info')).tag, 'fake-v2')

    await supervisor.callCore('test.crash')
    await waitFor(() => supervisor.status().state === 'ready' && supervisor.status().restarts === 1, 5_000)
    await supervisor.callCore('test.crash')
    await waitFor(() => supervisor.status().state === 'degraded' && supervisor.status().circuit_open, 5_000)

    await assert.rejects(() => supervisor.callCore('test.info'), { code: 'CORE_UNAVAILABLE' })
    const recovered = await supervisor.restart()
    assert.equal(recovered.restarted, true)
    assert.equal(supervisor.status().state, 'ready')
    assert.equal(supervisor.status().circuit_open, false)
})
