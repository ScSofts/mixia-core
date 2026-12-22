import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRuntime } from 'mixia-core'
import { createSandboxManager, createSandboxPack, sandboxConfigSchema } from 'mixia-sandbox'
import { temporaryDirectory } from './fixture.mjs'

/** Parse --label key=value flags from a docker create argument list. */
function extractLabels(args) {
    const entries = args
        .map((arg, index) => (arg === '--label' ? args[index + 1] : undefined))
        .filter((item) => typeof item === 'string')
        .map((pair) => {
            const split = pair.indexOf('=')
            return [pair.slice(0, split), pair.slice(split + 1)]
        })
    return Object.fromEntries(entries)
}

/** Create an in-memory fake DockerClient recording lifecycle calls and simulating failures. */
function createFakeDocker(behavior = {}) {
    let seq = 0
    const containers = new Map()
    const calls = []

    /** Record and return a fresh container ID on docker create. */
    async function create(args) {
        const id = `ctr-${++seq}`
        containers.set(id, { id, args: [...args], labels: extractLabels(args), running: false })
        calls.push({ op: 'create', id, args: [...args] })
        return id
    }

    /** Mark a container as running on docker start. */
    async function start(id) {
        calls.push({ op: 'start', id })
        const item = containers.get(id)
        if (!item) {
            throw new Error('No such container: ' + id)
        }
        item.running = true
    }

    /** Execute a scripted docker exec response, honoring AbortSignal when supplied. */
    async function exec(options) {
        calls.push({ op: 'exec', args: [...options.args], stdin: options.stdin })
        if (behavior.onExec) {
            return behavior.onExec(options)
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '', timedOut: false, truncated: false, aborted: false }
    }

    /** Record SIGKILL escalation against one container. */
    async function kill(id, signal) {
        calls.push({ op: 'kill', id, signal })
        const item = containers.get(id)
        if (item) {
            item.running = false
        }
    }

    /** Force-remove a container or simulate a cleanup failure to test quarantine. */
    async function remove(id, force) {
        calls.push({ op: 'remove', id, force })
        if (behavior.failRemove?.(id)) {
            throw new Error('docker daemon busy')
        }
        containers.delete(id)
    }

    /** Report live process count inside a container for stray-descendant detection. */
    async function countProcesses(id) {
        calls.push({ op: 'top', id })
        return behavior.processCount ? behavior.processCount(id) : 2
    }

    /** Report whether a container is currently running. */
    async function inspectRunning(id) {
        return Boolean(containers.get(id)?.running)
    }

    /** List containers matching every requested label key/value pair. */
    async function listByLabels(labels) {
        return [...containers.values()]
            .filter((item) => Object.entries(labels).every(([k, v]) => item.labels[k] === v))
            .map((item) => ({ id: item.id, state: item.running ? 'running' : 'exited', labels: item.labels }))
    }

    return {
        client: {
            /** Simulate a responsive Docker daemon ping. */
            ping: async () => undefined,
            create,
            start,
            exec,
            kill,
            remove,
            countProcesses,
            inspectRunning,
            listByLabels,
        },
        calls,
        containers,
    }
}

test('worker container reuses compatible slot, recreates on policy change and enforces atomic locks', async (t) => {
    const dir = temporaryDirectory(t)
    const fake = createFakeDocker()
    const config = sandboxConfigSchema.parse({ mount_mode: 'recreate' })
    let manager
    const runtime = await createRuntime({
        directory: dir,
        execution: {
            /** Forward slot release hook into the sandbox manager. */
            onSlotRelease: (slot, reason) => manager.lifecycleHooks.onSlotRelease(slot, reason),
            /** Forward task stop hook into the sandbox manager. */
            onTaskStop: (tid, owner) => manager.lifecycleHooks.onTaskStop(tid, owner),
            /** Forward merge directory replacement into the sandbox manager. */
            onWorkspaceReplace: (workspaceId) => manager.lifecycleHooks.onWorkspaceReplace(workspaceId),
            /** Forward shutdown cleanup into the sandbox manager. */
            close: () => manager.lifecycleHooks.close(),
        },
        /** Run no LLM turns; this test exercises manager and pack directly. */
        executor: async () => ({ content: 'unused' }),
    })
    manager = createSandboxManager({ config, dataDir: dir, storage: runtime.storage, docker: fake.client })
    runtime.catalog.register(createSandboxPack(manager))
    await runtime.storage.create('work')
    await mkdir(join(await runtime.storage.root('work'), 'src'), { recursive: true })

    const baseReq = {
        tid: 'w-1',
        role: 'worker',
        owner: { kind: 'worker', slot: 0 },
        assignment: 'a-1',
        workspaceId: 'work',
        toolchain: 'bash',
        command: 'echo first',
        lockScopes: [],
        network: false,
        signal: new globalThis.AbortController().signal,
    }
    const first = await manager.run(baseReq)
    assert.equal(first.read_only, true)
    const second = await manager.run({ ...baseReq, command: 'echo second' })
    assert.equal(second.exit_code, 0)
    assert.equal(fake.calls.filter((c) => c.op === 'create').length, 1)

    const held = await runtime.storage.locks.acquire(
        'work',
        'src',
        'other-task',
        5_000,
        new globalThis.AbortController().signal,
    )
    assert.equal(held.path, 'src')
    await assert.rejects(
        () => manager.run({ ...baseReq, lockScopes: ['src'] }),
        (error) => error.code === 'LOCKED',
    )
    assert.equal(fake.calls.filter((c) => c.op === 'create').length, 1)
    runtime.storage.locks.release('other-task', 'work', 'src')

    const third = await manager.run({ ...baseReq, lockScopes: ['src'] })
    assert.equal(third.read_only, false)
    assert.deepEqual(third.lock_scopes, ['src'])
    assert.equal(fake.calls.filter((c) => c.op === 'create').length, 2)
    assert.equal(fake.calls.filter((c) => c.op === 'remove').length, 1)

    await manager.run({
        ...baseReq,
        toolchain: 'python',
        code: 'print(1)',
        command: undefined,
        lockScopes: [],
    })
    assert.equal(fake.calls.filter((c) => c.op === 'create').length, 3)

    await runtime.storage.fork('work', 'branch')
    await writeFile(join(await runtime.storage.root('branch'), 'src', 'new.txt'), 'hi')
    await runtime.storage.merge('branch', 'work', 'user')
    assert.equal(fake.containers.size, 0)
    await runtime.close()
})

test('stray descendants, failed cleanup quarantine and kernel read-only enforcement work end to end', async (t) => {
    const dir = temporaryDirectory(t)
    let blockRemove = false
    const fake = createFakeDocker({
        /** Simulate a background process surviving inside ctr-1. */
        processCount: (id) => (id === 'ctr-1' ? 3 : 2),
        /** Simulate a failed docker rm on ctr-2 to trigger quarantine. */
        failRemove: (id) => blockRemove && id === 'ctr-2',
    })
    const config = sandboxConfigSchema.parse({ mount_mode: 'recreate' })
    const runtime = await createRuntime({
        directory: dir,
        /** Unused embedded executor. */
        executor: async () => ({ content: 'unused' }),
    })
    const manager = createSandboxManager({
        config,
        dataDir: dir,
        storage: runtime.storage,
        docker: fake.client,
    })
    await runtime.storage.create('work')
    await mkdir(join(await runtime.storage.root('work'), 'src'), { recursive: true })

    await manager.run({
        tid: 'k-1',
        role: 'kernel',
        owner: { kind: 'kernel', tid: 'k-1' },
        assignment: 'k-1',
        workspaceId: 'work',
        toolchain: 'node',
        code: 'console.log(1)',
        lockScopes: [],
        network: false,
        signal: new globalThis.AbortController().signal,
    })
    assert.equal(fake.containers.size, 0)
    assert(fake.calls.some((c) => c.op === 'kill' && c.id === 'ctr-1'))

    await manager.run({
        tid: 'w-2',
        role: 'worker',
        owner: { kind: 'worker', slot: 0 },
        assignment: 'a-2',
        workspaceId: 'work',
        toolchain: 'bash',
        command: 'echo write',
        lockScopes: ['src'],
        network: false,
        signal: new globalThis.AbortController().signal,
    })
    blockRemove = true
    await assert.rejects(
        () => manager.lifecycleHooks.onSlotRelease(0, 'cancelled'),
        (error) => error.code === 'LOCKED',
    )
    assert.equal(manager.status().quarantined_count, 1)
    assert.equal(manager.status().healthy, false)

    await assert.rejects(
        () =>
            manager.run({
                tid: 'w-3',
                role: 'worker',
                owner: { kind: 'worker', slot: 1 },
                assignment: 'a-3',
                workspaceId: 'work',
                toolchain: 'bash',
                command: 'echo blocked',
                lockScopes: ['src'],
                network: false,
                signal: new globalThis.AbortController().signal,
            }),
        (error) => error.code === 'LOCKED',
    )

    blockRemove = false
    const reconciled = await manager.reconcile()
    assert.equal(reconciled.cleaned, 1)
    assert.equal(reconciled.remaining_quarantine, 0)
    assert.equal(manager.status().healthy, true)
    await runtime.close()
})
