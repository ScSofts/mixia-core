import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync } from 'node:fs'
import { createStorage, edit, readChunk } from 'mixia-core'
import { planMerge } from '../packages/mixia-core/dist/workspace/merge.js'
import { temporaryDirectory } from './fixture.mjs'

test('a deleted directory conflicts with a new descendant and blocks unrelated writes', () => {
    const base = new Map([['notes', 'dir']])
    const source = new Map([['other', 'updated']])
    const destination = new Map([...base, ['notes/new', 'created']])
    assert.deepEqual(planMerge(source, destination, base), { conflicts: ['notes'], changes: [] })
})

test('chunk boundaries preserve UTF-8 and stale edits are rejected', (t) => {
    const storage = createStorage(temporaryDirectory(t))
    const file = storage.file(storage.create('work'), 'note')
    writeFileSync(file, 'a'.repeat(8191) + '🌱')
    const first = readChunk(file)
    assert.equal(first.next, 8191)
    assert.equal(readChunk(file, first.next).content, '🌱')
    const replacement = { revision: first.revision, content: 'updated' }
    const saved = edit(file, replacement)
    assert.equal(readChunk(file).revision, saved.revision)
    assert.throws(() => edit(file, replacement), { code: 'CONFLICT' })
})
