import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createStorage } from 'mixia-core'
import { createDockerClient, createSandboxManager, sandboxConfigSchema } from 'mixia-sandbox'
import { temporaryDirectory } from './fixture.mjs'

/** Determine whether opt-in live Docker tests are enabled and the local engine responds. */
async function canRunLiveDocker() {
    if (process.env.MIXIA_DOCKER_TESTS !== '1') {
        return false
    }
    try {
        await createDockerClient(sandboxConfigSchema.parse({})).ping()
        return true
    } catch {
        return false
    }
}

test('live Docker smoke: read-only defaults, writable scopes, kernel tmpfs and protected WORKSPACE.md', async (t) => {
    if (!(await canRunLiveDocker())) {
        t.skip('Set MIXIA_DOCKER_TESTS=1 with a running Docker daemon to run live container tests')
        return
    }
    const dir = temporaryDirectory(t)
    const storage = await createStorage(dir)
    await storage.create('live')
    const root = await storage.root('live')
    await mkdir(join(root, 'work'), { recursive: true })

    const manager = createSandboxManager({
        config: sandboxConfigSchema.parse({}),
        dataDir: dir,
        storage,
    })

    try {
        const kernelRun = await manager.run({
            tid: 'k-live',
            role: 'kernel',
            owner: { kind: 'kernel', tid: 'k-live' },
            assignment: 'k-live',
            workspaceId: 'live',
            toolchain: 'bash',
            command:
                'echo ok > /tmp/scratch.txt && cat /tmp/scratch.txt && (echo bad >> /workspace/WORKSPACE.md 2>/dev/null && echo WRITABLE || echo READONLY)',
            lockScopes: [],
            network: false,
            signal: new globalThis.AbortController().signal,
        })
        assert.equal(kernelRun.exit_code, 0)
        assert.match(kernelRun.stdout, /ok/)
        assert.match(kernelRun.stdout, /READONLY/)

        const workerWrite = await manager.run({
            tid: 'w-live',
            role: 'worker',
            owner: { kind: 'worker', slot: 0 },
            assignment: 'w-live',
            workspaceId: 'live',
            toolchain: 'bash',
            command: 'echo hello-sandbox > /workspace/work/out.txt',
            lockScopes: ['work'],
            network: false,
            signal: new globalThis.AbortController().signal,
        })
        assert.equal(workerWrite.exit_code, 0)
        assert.equal((await readFile(join(root, 'work', 'out.txt'), 'utf8')).trim(), 'hello-sandbox')
    } finally {
        await manager.close()
    }
})
