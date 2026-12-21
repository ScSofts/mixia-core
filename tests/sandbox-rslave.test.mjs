import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { createStorage } from 'mixia-core'
import {
    buildContainerSpec,
    buildCreatePayload,
    createSandboxManager,
    defaultSandboxConfig,
    hashHomeDirectory,
    mapHostPath,
    sandboxConfigSchema,
} from 'mixia-sandbox'
import { temporaryDirectory } from './fixture.mjs'

/** Create a fake MountController recording rslave stage and scope transitions. */
function createFakeMountController(behavior = {}) {
    const ops = []
    return {
        ops,
        controller: {
            mode: 'rslave',
            /** Record creation of a per-owner rslave staging mount. */
            prepareStage: async (ownerKey, workspaceRoot) => {
                const hostStagePath = `/stage/${ownerKey}`
                ops.push({ op: 'prepare', ownerKey, workspaceRoot })
                return { hostStagePath, mountSourcePath: hostStagePath, propagation: 'rslave' }
            },
            /** Record live scope additions/removals or simulate EBUSY failure. */
            syncScopes: async (stage, current, next) => {
                ops.push({
                    op: 'sync',
                    stage: stage.hostStagePath,
                    from: current.map((i) => i.scope),
                    to: next.map((i) => i.scope),
                })
                if (behavior.failSync?.(current, next)) {
                    throw new Error('umount: target is busy (EBUSY)')
                }
            },
            /** Record writable scope clearance on slot idle or simulate EBUSY failure. */
            clearScopes: async (stage, current) => {
                ops.push({ op: 'clear', stage: stage.hostStagePath, scopes: current.map((i) => i.scope) })
                if (behavior.failClear?.()) {
                    throw new Error('umount: target is busy (EBUSY)')
                }
            },
            /** Record complete stage unmount after container removal. */
            teardownStage: async (stage, current) => {
                ops.push({ op: 'teardown', stage: stage.hostStagePath, scopes: current.map((i) => i.scope) })
            },
            /** Record home-level stale staging mount cleanup. */
            reconcileHome: async (dataDir) => {
                ops.push({ op: 'reconcile', dataDir })
                return 0
            },
        },
    }
}

/** Create a lightweight fake DockerClient supporting createFromSpec and live container tracking. */
function createSpecDocker(timeline = []) {
    let seq = 0
    const running = new Set()
    const created = []
    const removed = []
    return {
        created,
        removed,
        client: {
            /** Simulate healthy Docker ping. */
            ping: async () => undefined,
            /** Unused CLI create path when createFromSpec is implemented. */
            create: async () => {
                throw new Error('unexpected CLI create')
            },
            /** Record structured JSON container creation payload. */
            createFromSpec: async (payload) => {
                const id = `sock-ctr-${++seq}`
                created.push({ id, payload })
                timeline.push(`create:${id}`)
                return id
            },
            /** Mark container running on start. */
            start: async (id) => {
                running.add(id)
                timeline.push(`start:${id}`)
            },
            /** Simulate clean command execution. */
            exec: async (options) => ({
                exitCode: 0,
                stdout: `${options.containerId}:${options.cwd}\n`,
                stderr: '',
                timedOut: false,
                truncated: false,
                aborted: false,
            }),
            /** Mark container stopped on kill. */
            kill: async (id) => {
                running.delete(id)
            },
            /** Record container removal. */
            remove: async (id) => {
                running.delete(id)
                removed.push(id)
            },
            /** Report healthy idle process count. */
            countProcesses: async () => 2,
            /** Report whether container is currently running. */
            inspectRunning: async (id) => running.has(id),
            /** Return empty orphan list. */
            listByLabels: async () => [],
        },
    }
}

test('buildCreatePayload and mapHostPath build hardened rslave JSON container specs', () => {
    const config = defaultSandboxConfig()
    const spec = buildContainerSpec({
        owner: { kind: 'worker', slot: 0 },
        assignment: 'a-1',
        workspaceId: 'proj',
        workspaceRoot: '/var/lib/mixia/workspaces/proj',
        workspaceEpoch: 0,
        toolchain: 'bash',
        policy: config.toolchains.bash,
        user: config.user,
        network: 'none',
        scopes: [],
    })
    const payload = buildCreatePayload(spec, hashHomeDirectory('/var/lib/mixia'), 'inst-1', {
        source: '/host/mixia/.sandbox-mounts/worker_0',
        propagation: 'rslave',
    })
    assert.equal(payload.HostConfig.Init, true)
    assert.equal(payload.HostConfig.ReadonlyRootfs, true)
    assert.deepEqual(payload.HostConfig.CapDrop, ['ALL'])
    assert.deepEqual(payload.HostConfig.Mounts, [
        {
            Type: 'bind',
            Source: '/host/mixia/.sandbox-mounts/worker_0',
            Target: '/workspace',
            ReadOnly: true,
            BindOptions: { Propagation: 'rslave' },
        },
    ])
    assert.equal(
        mapHostPath('/var/lib/mixia/.sandbox-mounts/worker_0', '/var/lib/mixia', '/srv/mixia'),
        '/srv/mixia/.sandbox-mounts/worker_0',
    )
})

test('rslave lifecycle switches RO/RW in place, handles EBUSY fallback and keeps idle container warm', async (t) => {
    const dir = temporaryDirectory(t)
    const storage = await createStorage(dir)
    await storage.create('proj')
    const root = await storage.root('proj')
    await mkdir(join(root, 'a'), { recursive: true })
    await mkdir(join(root, 'b'), { recursive: true })

    let failNextSync = false
    let failNextClear = false
    const timeline = []
    const fakeMount = createFakeMountController({
        /** Trigger EBUSY on live unmount of an active scope to test recreate fallback. */
        failSync: (current, next) => {
            timeline.push(
                `sync:${current.map((i) => i.scope).join(',')}>${next.map((i) => i.scope).join(',')}`,
            )
            return failNextSync && current.length > 0
        },
        /** Trigger EBUSY on idle scope clearance to test teardown fallback. */
        failClear: () => failNextClear,
    })
    const fakeDocker = createSpecDocker(timeline)
    const manager = createSandboxManager({
        config: sandboxConfigSchema.parse({ mount_mode: 'rslave' }),
        dataDir: dir,
        storage,
        docker: fakeDocker.client,
        mount: fakeMount.controller,
    })
    t.after(() => manager.close())

    const baseReq = {
        tid: 'w-1',
        role: 'worker',
        owner: { kind: 'worker', slot: 0 },
        assignment: 'a-1',
        workspaceId: 'proj',
        toolchain: 'bash',
        command: 'echo ok',
        network: false,
        signal: new globalThis.AbortController().signal,
    }

    await manager.run({ ...baseReq, lockScopes: [] })
    await manager.run({ ...baseReq, lockScopes: ['a'] })
    await manager.run({ ...baseReq, lockScopes: ['b'] })
    await manager.run({ ...baseReq, lockScopes: [] })
    assert.equal(fakeDocker.created.length, 1)
    assert.equal(fakeDocker.created[0].payload.HostConfig.Mounts[0].BindOptions.Propagation, 'rslave')
    assert.deepEqual(fakeDocker.created[0].payload.HostConfig.Mounts[1], {
        Type: 'bind',
        Source: await storage.root('global'),
        Target: '/global',
        ReadOnly: true,
    })

    await manager.run({ ...baseReq, lockScopes: ['a'] })
    await manager.lifecycleHooks.onSlotRelease(0, 'idle')
    assert.equal(fakeDocker.removed.length, 0)
    assert.equal(manager.lifecycleHooks.describeOwner({ kind: 'worker', slot: 0 })?.read_only, true)

    await manager.run({ ...baseReq, lockScopes: ['a'] })
    failNextSync = true
    await manager.run({ ...baseReq, lockScopes: ['b'] })
    failNextSync = false
    assert.equal(fakeDocker.created.length, 2)
    assert.equal(fakeDocker.removed.length, 1)
    assert(
        timeline.indexOf('start:sock-ctr-2') < timeline.lastIndexOf('sync:>b'),
        'Initial writable rslave scopes must be mounted after docker.start so runc does not remount them RO',
    )

    failNextClear = true
    await manager.lifecycleHooks.onSlotRelease(0, 'idle')
    failNextClear = false
    assert.equal(fakeDocker.removed.length, 2)
    assert.equal(manager.lifecycleHooks.describeOwner({ kind: 'worker', slot: 0 }), null)

    await manager.reconcile()
    assert(fakeMount.ops.some((entry) => entry.op === 'reconcile'))
})
