import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { contentRevision, createStorage, edit, readChunk, readText, viewDefaults } from 'mixia-core'
import { filesystem } from 'mixia-fs'
import { createRevisionCache } from '../packages/core/mixia-core/dist/workspace/revision-cache.js'
import { planMerge } from '../packages/core/mixia-core/dist/workspace/merge.js'
import { temporaryDirectory } from './fixture.mjs'

test('a deleted directory conflicts with a new descendant and blocks unrelated writes', () => {
    const base = new Map([['notes', 'dir']])
    const source = new Map([['other', 'updated']])
    const destination = new Map([...base, ['notes/new', 'created']])
    assert.deepEqual(planMerge(source, destination, base), { conflicts: ['notes'], changes: [] })
})

test('chunk boundaries preserve UTF-8 and stale edits are rejected', async (t) => {
    const storage = await createStorage(temporaryDirectory(t))
    const file = await storage.file(await storage.create('work'), 'note')
    await writeFile(file, 'a'.repeat(8191) + '🌱')
    const first = await readText(file)
    assert.equal(first.next, 8191)
    assert.equal(first.revision, undefined)
    assert.equal((await readChunk(file, first.next)).content, '🌱')
    const requested = await readChunk(file, 0, viewDefaults, true)
    assert.equal(requested.revision, contentRevision('a'.repeat(8191) + '🌱'))
    assert.equal((await readChunk(file, first.next)).revision, requested.revision)
    const replacement = { revision: requested.revision, content: 'updated' }
    const saved = await edit(file, replacement)
    assert.equal((await readChunk(file)).revision, saved.revision)
    await assert.rejects(() => edit(file, replacement), { code: 'CONFLICT' })
})

test('page reads skip cold hashes and share file revisions with stat until a change', async (t) => {
    const storage = await createStorage(temporaryDirectory(t))
    const id = await storage.create('work')
    const file = await storage.file(id, 'note')
    const tools = filesystem(storage, { max_bytes: 4 }).tools
    /** Invoke the pack using the same authorized task and configured page budget. */
    const run = (name, args = {}) =>
        tools
            .find((tool) => tool.name === name)
            .execute({ path: 'note', ...args }, { task: { workspace_id: id } })
    await writeFile(file, 'abcdefgh')
    assert.equal((await run('fs.stat', { include_revision: false })).revision, undefined)
    const first = await run('fs.read')
    assert.equal(first.content, 'abcd')
    assert.equal(first.revision, undefined)
    assert.equal(first.next, 4)
    const stat = await run('fs.stat')
    assert.equal(stat.revision, contentRevision('abcdefgh'))
    const last = await run('fs.read', { offset: first.next })
    assert.equal(last.revision, stat.revision)
    assert.equal(last.content, 'efgh')
    assert.equal(last.truncated, false)
    await storage.mutate(id, 'note', 'writer', (name) => writeFile(name, 'abcdefgh'))
    assert.equal((await run('fs.read')).revision, undefined)
    await writeFile(file, 'changed externally')
    assert.equal((await run('fs.stat')).revision, contentRevision('changed externally'))
    await assert.rejects(edit(file, { revision: stat.revision, content: 'lost' }), { code: 'CONFLICT' })
})

test('digest cache coalesces requests and evicts failed, stale and least recently used entries', async () => {
    const cache = createRevisionCache(2)
    const pending = Promise.withResolvers()
    const first = cache.get('tree/a', '1', () => pending.promise)
    assert.equal(cache.peek('tree/a', '1'), undefined)
    assert.equal(cache.get('tree/a', '1', assert.fail), first)
    pending.resolve('a')
    await first
    await cache.get('tree/b', '1', async () => 'b')
    assert.equal(cache.peek('tree/a', '1'), 'a')
    await cache.get('tree/c', '1', async () => 'c')
    assert.equal(cache.peek('tree/b', '1'), undefined)
    assert.equal(cache.peek('tree/a', '2'), undefined)
    cache.invalidate('tree', true)
    assert.equal(cache.peek('tree/c', '1'), undefined)
    await assert.rejects(
        cache.get('tree/a', '2', async () => {
            throw new Error('read failed')
        }),
        /read failed/,
    )
    assert.equal(await cache.get('tree/a', '2', async () => 'retry'), 'retry')
})
