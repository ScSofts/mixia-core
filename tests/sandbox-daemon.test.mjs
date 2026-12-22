import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, writeFile } from 'node:fs/promises'
import { createDaemon, initializeHome, loadDaemonConfig } from 'mixia-daemon'
import { hashHomeDirectory, LABEL_HOME_HASH, LABEL_MANAGED } from 'mixia-sandbox'
import { temporaryDirectory } from './fixture.mjs'

/** Send one authenticated JSON-RPC 2.0 POST call to the daemon HTTP gateway. */
async function rpcPost(url, token, method, params = {}) {
    const response = await globalThis.fetch(`${url}/v1/rpc`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'req-1', method, params }),
    })
    assert.equal(response.status, 200)
    return response.json()
}

/** Build a fake DockerClient pre-seeded with one orphan for this home and one from another home. */
function createOrphanDocker(dataDir) {
    const homeHash = hashHomeDirectory(dataDir)
    const containers = new Map([
        [
            'orphan-mine',
            {
                id: 'orphan-mine',
                state: 'running',
                labels: { [LABEL_MANAGED]: 'true', [LABEL_HOME_HASH]: homeHash },
            },
        ],
        [
            'other-home',
            {
                id: 'other-home',
                state: 'running',
                labels: { [LABEL_MANAGED]: 'true', [LABEL_HOME_HASH]: '0000000000000000' },
            },
        ],
    ])
    const removed = []

    return {
        removed,
        containers,
        client: {
            /** Simulate healthy Docker daemon ping. */
            ping: async () => undefined,
            /** Unused create stub. */
            create: async () => 'ctr-1',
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
            /** Record forced removal of orphaned containers. */
            remove: async (id) => {
                removed.push(id)
                containers.delete(id)
            },
            /** Report healthy idle process count. */
            countProcesses: async () => 2,
            /** Report whether container still exists. */
            inspectRunning: async (id) => containers.has(id),
            /** Filter containers by exact label pairs. */
            listByLabels: async (labels) =>
                [...containers.values()].filter((item) =>
                    Object.entries(labels).every(([key, value]) => item.labels[key] === value),
                ),
        },
    }
}

test('initializeHome writes [sandbox] defaults, preserves edits and daemon reconciles orphans on startup', async (t) => {
    const dir = temporaryDirectory(t)
    const home = await initializeHome(dir, { port: 0 })
    const initial = await loadDaemonConfig(dir)
    assert.equal(initial.sandbox.transport, 'auto')
    assert.equal(initial.sandbox.mount_mode, 'auto')
    assert.equal(initial.sandbox.toolchains.bash.allow_network, false)
    assert.equal(initial.sandbox.toolchains.python.image, 'python:3.12-slim')
    assert.equal(initial.sandbox.toolchains.node.image, 'node:22-slim')

    const toml = await readFile(home.daemonConfig, 'utf8')
    const editedToml = toml.replace(/(\[sandbox\][\s\S]*?mount_mode\s*=\s*)"auto"/, '$1"recreate"')
    assert.notEqual(editedToml, toml)
    await writeFile(home.daemonConfig, editedToml, 'utf8')
    await initializeHome(dir, { port: 0 })
    const reloaded = await loadDaemonConfig(dir)
    assert.equal(reloaded.sandbox.mount_mode, 'recreate')

    const fakeDocker = createOrphanDocker(reloaded.paths.root)
    const daemon = await createDaemon({ directory: dir, port: 0, dockerClient: fakeDocker.client })
    t.after(() => daemon.close(1_000))
    const bound = await daemon.start()

    assert.deepEqual(fakeDocker.removed, ['orphan-mine'])
    assert(fakeDocker.containers.has('other-home'))

    const status = await rpcPost(bound.url, daemon.config.token, 'daemon.status')
    assert.deepEqual(status.result.sandbox, {
        healthy: true,
        active_containers: 0,
        quarantined_count: 0,
    })

    const sandboxStatus = await rpcPost(bound.url, daemon.config.token, 'daemon.sandbox.status')
    assert.equal(sandboxStatus.result.healthy, true)
    assert.deepEqual(sandboxStatus.result.quarantined, [])

    const manualReconcile = await rpcPost(bound.url, daemon.config.token, 'daemon.sandbox.reconcile')
    assert.deepEqual(manualReconcile.result, {
        cleaned: 0,
        cleared_quarantine: 0,
        remaining_quarantine: 0,
    })
})
