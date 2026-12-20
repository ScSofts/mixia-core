import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { createRecoveryStore, createVersionRegistry } from 'mixia-daemon'
import { temporaryDirectory } from './fixture.mjs'

const entry = fileURLToPath(new URL('./fixtures/fake-core.mjs', import.meta.url))

/** Represent the unchanged checkpoint returned by session.list after a crash. */
function interrupted(tid) {
    return { tid, workspace_id: 'work', created_at: 1, status: 'waiting' }
}

test('legacy recovery state remembers dismissal and distinguishes a resumed tree after reopening', async (t) => {
    const file = join(temporaryDirectory(t), 'state.json')
    await writeFile(file, JSON.stringify({ active_kernels: ['old'], interrupted_sessions: [] }))
    const store = await createRecoveryStore(file)
    const sessions = [interrupted('old'), interrupted('source')]
    await store.markInterrupted(sessions, 'crash')
    await Promise.all([store.dismiss('old'), store.trackKernelStart('new', 'source')])
    await assert.rejects(store.dismiss('old'), { code: 'NOT_FOUND' })
    const restored = await createRecoveryStore(file)
    assert.deepEqual(restored.activeKernelIds(), ['new'])
    const added = await restored.markInterrupted([...sessions, interrupted('new')], 'startup')
    assert.deepEqual(
        added.map((session) => session.tid),
        ['new'],
    )
    assert.deepEqual(restored.list(), added)
    await restored.forget('old')
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual(saved.resolved_sessions, ['source'])
})

test('concurrent kernel notifications persist in arrival order across restarts', async (t) => {
    const file = join(temporaryDirectory(t), 'state.json')
    const store = await createRecoveryStore(file)
    const ids = Array.from({ length: 24 }, (_, index) => 'kernel-' + index)
    const completed = ids.filter((_, index) => index % 2 === 0)
    const pending = ids.filter((_, index) => index % 2 !== 0)
    await Promise.all([
        ...ids.map((tid) => store.trackRuntimeEvent({ tid, kernel_tid: tid, type: 'task_created' })),
        ...completed.map((tid) => store.trackRuntimeEvent({ tid, kernel_tid: tid, type: 'task_accepted' })),
    ])
    const restored = await createRecoveryStore(file)
    assert.deepEqual(restored.activeKernelIds(), pending.sort())
    assert.deepEqual(restored.activeKernelIds(), store.activeKernelIds())
})

test('overlapping registry edits validate against earlier commits and persist the last active version', async (t) => {
    const file = join(temporaryDirectory(t), 'versions.json')
    const registry = await createVersionRegistry(file, entry)
    await Promise.all([
        registry.register({ id: 'v2', entry }),
        registry.register({ id: 'v3', entry }),
        registry.setActive('v2'),
        assert.rejects(registry.remove('v2'), { code: 'BUSY' }),
        assert.rejects(registry.register({ id: 'v2', entry }), { code: 'BUSY' }),
        assert.rejects(registry.register({ id: 'v3', entry }, 'v3'), { code: 'BUSY' }),
        registry.setActive('v3'),
        registry.remove('v2'),
    ])
    const restored = await createVersionRegistry(file)
    assert.equal(restored.active().id, 'v3')
    assert.deepEqual(
        restored.list().targets.map((target) => target.id),
        ['local', 'v3'],
    )
    assert.deepEqual(restored.list(), registry.list())
})

test('failed replacement keeps the previous snapshot and the queue accepts a retry', async (t) => {
    const dir = temporaryDirectory(t)
    const file = join(dir, 'state.json')
    const store = await createRecoveryStore(file)
    await store.markInterrupted([interrupted('old')], 'crash')
    await rename(file, join(dir, 'previous.json'))
    await mkdir(file)
    await assert.rejects(store.dismiss('old'))
    assert.equal(store.list()[0].tid, 'old')
    assert.deepEqual((await readdir(dir)).sort(), ['previous.json', 'state.json'])
    await rename(file, join(dir, 'blocker'))
    await store.dismiss('old')
    assert.deepEqual((await createRecoveryStore(file)).list(), [])
})
