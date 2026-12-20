import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import { inspect, createLocks, createRuntime, createStorage } from 'mixia-core'
import { filesystem } from 'mixia-fs'
import { temporaryDirectory } from './fixture.mjs'

/** Address a test write in the regular workspace unless explicitly targeting global storage. */
const scope = (path, workspace_id = 'work') => ({ workspace_id, path })

/** Acquire a task lock with a bounded wait so a regression cannot hang the suite. */
const hold = (locks, path, owner = 'other', id = 'work') =>
    locks.acquire(id, path, owner, 1000, new globalThis.AbortController().signal)

test('reject circular joins and lock waits without rejecting an independent any-child alternative', async () => {
    const locks = createLocks(() => undefined)
    await hold(locks, 'src', 'parent')
    const clear = locks.dependencies.wait('parent', ['child'], 'all', true)
    await assert.rejects(hold(locks, 'src/item', 'child'), { code: 'DEADLOCK' })
    clear()
    const any = locks.dependencies.wait('parent', ['child', 'other'], 'any', true)
    const pending = hold(locks, 'src/item', 'child')
    const approve = locks.dependencies.approval('other', 'parent')
    any()
    approve()
    locks.release('parent')
    assert.equal((await pending).owner_tid, 'child')
    await hold(locks, 'dist', 'other')
    const blocked = hold(locks, 'dist', 'child')
    await assert.rejects(hold(locks, 'src', 'other'), { code: 'DEADLOCK' })
    locks.release('other')
    assert.equal((await blocked).owner_tid, 'child')
})

test('atomic write scopes exclude overlapping writers until cleanup finishes', async () => {
    const locks = createLocks(() => undefined)
    const stopped = Promise.withResolvers()
    const active = locks.withWrites('writer', [scope('out'), scope('assets/logo')], () => stopped.promise)
    locks.release('writer')
    assert.throws(() => locks.writable('work', 'assets', 'writer'), { code: 'DENIED' })
    locks.writable('work', 'out/note', 'writer')
    await assert.rejects(() => locks.withWrites('other', [scope('assets')], assert.fail), { code: 'LOCKED' })
    await assert.rejects(() => locks.withWrites('other', [scope('free'), scope('out/note')], assert.fail), {
        code: 'LOCKED',
    })
    const independent = [scope('output'), scope('assets/new'), scope('out', 'global')]
    await locks.withWrites('other', independent, () => assert.equal(locks.list().length, 5))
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

test('a pending host write excludes snapshots and overlapping calls from the same owner', async (t) => {
    const storage = await createStorage(temporaryDirectory(t))
    const id = await storage.create('work')
    const draft = await storage.fork(id, 'draft')
    const finish = Promise.withResolvers()
    const pending = storage.mutate(id, 'note', 'user', async (file) => {
        await finish.promise
        await writeFile(file, 'saved')
    })
    try {
        await assert.rejects(storage.mutate(id, 'note', 'user', assert.fail), { code: 'LOCKED' })
        await assert.rejects(storage.merge(draft, id, 'user'), { code: 'LOCKED' })
        await assert.rejects(storage.fork(id, 'copy'), { code: 'LOCKED' })
        await storage.mutate(id, 'other', 'user', (file) => writeFile(file, 'independent'))
        assert.deepEqual(
            storage.locks.list().map((lock) => lock.path),
            ['note'],
        )
    } finally {
        finish.resolve()
        await pending
    }
    const copy = await storage.fork(id, 'copy')
    assert.equal(await readFile(await storage.file(copy, 'note'), 'utf8'), 'saved')
    assert.deepEqual(storage.locks.list(), [])
})

test('automatic mutations preserve task reservations and require authorized paths', async (t) => {
    const storage = await createStorage(temporaryDirectory(t))
    const id = await storage.create('work')
    const task = await hold(storage.locks, 'out', 'writer')
    await assert.rejects(() => storage.writable(id, 'other', 'writer'), { code: 'DENIED' })
    await assert.rejects(() => storage.mutate(id, 'WORKSPACE.md', 'writer', assert.fail), { code: 'DENIED' })
    await assert.rejects(() => storage.mutate(id, 'out/a', 'other', assert.fail), { code: 'LOCKED' })
    await storage.mutate(id, 'note', 'writer', async (file) => {
        assert.equal(await storage.writable(id, 'note', 'writer'), file)
        await assert.rejects(() => storage.mutate(id, 'note', 'other', assert.fail), { code: 'LOCKED' })
        await writeFile(file, 'text')
    })
    const key = await storage.recycle(id, 'note', 'writer')
    await assert.rejects(() => storage.restore(id, key, 'out', 'user'), { code: 'LOCKED' })
    await storage.restore(id, key, 'out', 'writer')
    assert.equal(await readFile(await storage.file(id, 'out'), 'utf8'), 'text')
    assert.deepEqual(storage.locks.list(), [task])
})

test('moves lock both workspaces while copies permit a locked source', async (t) => {
    const storage = await createStorage(temporaryDirectory(t))
    const id = await storage.create('work')
    const original = await storage.file(id, 'source')
    await writeFile(original, 'asset')
    /** Move the same source after each conflicting owner leaves. */
    const move = () => storage.transfer(id, 'source', 'global', 'target', 'user', true)
    const lock = await hold(storage.locks, 'target', 'destination', 'global')
    await assert.rejects(move, { code: 'LOCKED' })
    assert.deepEqual(storage.locks.list(), [lock])
    assert.equal(await inspect(await storage.file('global', 'target')), undefined)
    storage.locks.release('destination')
    await hold(storage.locks, 'source')
    await assert.rejects(move, { code: 'LOCKED' })
    await storage.transfer(id, 'source', 'global', 'copy', 'user', false)
    assert.equal(await readFile(original, 'utf8'), 'asset')
    storage.locks.release('other')
    await move()
    assert.equal(await inspect(original), undefined)
    assert.equal(await readFile(await storage.file('global', 'target'), 'utf8'), 'asset')
    assert.deepEqual(storage.locks.list(), [])
})

test('a locked merge leaves every destination and the merge baseline unchanged', async (t) => {
    const storage = await createStorage(temporaryDirectory(t))
    const id = await storage.create('work')
    const fork = await storage.fork(id, 'draft')
    await writeFile(await storage.file(fork, 'first'), 'one')
    await writeFile(await storage.file(fork, 'second'), 'two')
    const held = await hold(storage.locks, 'second')
    await assert.rejects(() => storage.merge(fork, id, 'user'), { code: 'LOCKED' })
    assert.equal(await inspect(await storage.file(id, 'first')), undefined)
    assert.deepEqual(storage.locks.list(), [held])
    storage.locks.release('other')
    assert.deepEqual((await storage.merge(fork, id, 'user')).changes.sort(), ['first', 'second'])
    assert.deepEqual(storage.locks.list(), [])
})

test('filesystem tools reserve writes without granting explicit lock authority', async (t) => {
    const seen = []
    const runtime = await createRuntime({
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
            return call ? { calls: [{ name: 'call', args: call }] } : { content: 'finished' }
        },
    })
    runtime.catalog.register(filesystem(runtime.storage))
    const id = await runtime.storage.create('work')
    const held = await hold(runtime.storage.locks, 'blocked')
    const tid = await runtime.start(id, 'Edit', ['fs.create.workspace', 'fs.write.workspace'])
    assert.equal((await runtime.wait(tid)).status, 'accepted')
    assert.equal(await readFile(await runtime.storage.file(id, 'note'), 'utf8'), 'after')
    assert.deepEqual(
        seen.slice(2).map((result) => result.code),
        ['LOCKED', 'DENIED'],
    )
    assert.deepEqual(runtime.storage.locks.list(), [held])
})
