import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { createLocks, createRuntime, createStorage } from 'mixia-core'
import { filesystem } from 'mixia-fs'
import { temporaryDirectory } from './fixture.mjs'

/** Address a test write in the regular workspace unless explicitly targeting global storage. */
const scope = (path, workspace_id = 'work') => ({ workspace_id, path })

/** Acquire a task lock with a bounded wait so a regression cannot hang the suite. */
const hold = (locks, path, owner = 'other', id = 'work') =>
    locks.acquire(id, path, owner, 1000, new globalThis.AbortController().signal)

test('atomic write scopes exclude overlapping writers until cleanup finishes', async () => {
    const locks = createLocks(() => undefined)
    const stopped = Promise.withResolvers()
    const active = locks.withWrites('writer', [scope('out'), scope('assets/logo')], () => stopped.promise)
    locks.release('writer')
    assert.throws(() => locks.writable('work', 'assets', 'writer'), { code: 'DENIED' })
    locks.writable('work', 'out/note', 'writer')
    assert.throws(() => locks.withWrites('other', [scope('assets')], assert.fail), { code: 'LOCKED' })
    assert.throws(() => locks.withWrites('other', [scope('free'), scope('out/note')], assert.fail), {
        code: 'LOCKED',
    })
    const independent = [scope('output'), scope('assets/new'), scope('out', 'global')]
    locks.withWrites('other', independent, () => assert.equal(locks.list().length, 5))
    assert.equal(locks.list().length, 2)

    const controller = new globalThis.AbortController()
    const cancelled = locks.acquire('work', 'out', 'cancelled', 1000, controller.signal)
    controller.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    const waiting = hold(locks, 'out/file')
    stopped.reject(new Error('interrupted'))
    await assert.rejects(active, /interrupted/)
    assert.deepEqual(locks.list(), [await waiting])
    locks.release('other')
    assert.deepEqual(locks.list(), [])
})

test('automatic mutations preserve task reservations and require authorized paths', async (t) => {
    const storage = createStorage(temporaryDirectory(t))
    const id = storage.create('work')
    const task = await hold(storage.locks, 'out', 'writer')
    assert.throws(() => storage.writable(id, 'other', 'writer'), { code: 'DENIED' })
    assert.throws(() => storage.mutate(id, 'WORKSPACE.md', 'writer', assert.fail), { code: 'DENIED' })
    assert.throws(() => storage.mutate(id, 'out/a', 'other', assert.fail), { code: 'LOCKED' })
    storage.mutate(id, 'note', 'writer', (file) => {
        assert.equal(storage.writable(id, 'note', 'writer'), file)
        assert.throws(() => storage.mutate(id, 'note', 'other', assert.fail), { code: 'LOCKED' })
        writeFileSync(file, 'text')
    })
    const key = storage.recycle(id, 'note', 'writer')
    assert.throws(() => storage.restore(id, key, 'out', 'user'), { code: 'LOCKED' })
    storage.restore(id, key, 'out', 'writer')
    assert.equal(readFileSync(storage.file(id, 'out'), 'utf8'), 'text')
    assert.deepEqual(storage.locks.list(), [task])
})

test('moves lock both workspaces while copies permit a locked source', async (t) => {
    const storage = createStorage(temporaryDirectory(t))
    const id = storage.create('work')
    const original = storage.file(id, 'source')
    writeFileSync(original, 'asset')
    /** Move the same source after each conflicting owner leaves. */
    const move = () => storage.transfer(id, 'source', 'global', 'target', 'user', true)
    const lock = await hold(storage.locks, 'target', 'destination', 'global')
    assert.throws(move, { code: 'LOCKED' })
    assert.deepEqual(storage.locks.list(), [lock])
    assert.equal(existsSync(storage.file('global', 'target')), false)
    storage.locks.release('destination')
    await hold(storage.locks, 'source')
    assert.throws(move, { code: 'LOCKED' })
    storage.transfer(id, 'source', 'global', 'copy', 'user', false)
    assert.equal(readFileSync(original, 'utf8'), 'asset')
    storage.locks.release('other')
    move()
    assert.equal(existsSync(original), false)
    assert.equal(readFileSync(storage.file('global', 'target'), 'utf8'), 'asset')
    assert.deepEqual(storage.locks.list(), [])
})

test('a locked merge leaves every destination and the merge baseline unchanged', async (t) => {
    const storage = createStorage(temporaryDirectory(t))
    const id = storage.create('work')
    const fork = storage.fork(id, 'draft')
    writeFileSync(storage.file(fork, 'first'), 'one')
    writeFileSync(storage.file(fork, 'second'), 'two')
    const held = await hold(storage.locks, 'second')
    assert.throws(() => storage.merge(fork, id, 'user'), { code: 'LOCKED' })
    assert.equal(existsSync(storage.file(id, 'first')), false)
    assert.deepEqual(storage.locks.list(), [held])
    storage.locks.release('other')
    assert.deepEqual(storage.merge(fork, id, 'user').changes.sort(), ['first', 'second'])
    assert.deepEqual(storage.locks.list(), [])
})

test('filesystem tools reserve writes without granting explicit lock authority', async (t) => {
    const seen = []
    const runtime = createRuntime({
        directory: temporaryDirectory(t),
        /** Create and edit a file, then try a blocked mutation and an unauthorized lock. */
        executor: async ({ task, results }) => {
            seen.push(...results)
            const path = 'note'
            const calls = [
                { name: 'fs.create', args: { path, content: 'before' } },
                { name: 'fs.write', args: { path, content: 'after', revision: seen[0]?.result?.revision } },
                { name: 'fs.create', args: { path: 'blocked/item' } },
                { name: 'fs.lock', args: { path } },
            ]
            const call = calls[task.rounds - 1]
            return call ? { calls: [call] } : { content: 'finished' }
        },
    })
    runtime.catalog.register(filesystem(runtime.storage))
    const id = runtime.storage.create('work')
    const held = await hold(runtime.storage.locks, 'blocked')
    const tid = runtime.start(id, 'Edit', ['fs.create.workspace', 'fs.write.workspace'])
    assert.equal((await runtime.wait(tid)).status, 'accepted')
    assert.equal(readFileSync(runtime.storage.file(id, 'note'), 'utf8'), 'after')
    assert.deepEqual(
        seen.slice(2).map((result) => result.code),
        ['LOCKED', 'DENIED'],
    )
    assert.deepEqual(runtime.storage.locks.list(), [held])
})
