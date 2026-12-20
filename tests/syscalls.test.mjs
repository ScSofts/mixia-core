import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { createRuntime } from 'mixia-core'
import { filesystem } from 'mixia-fs'
import { createApi } from '../packages/apps/mixia-cli/dist/api/index.js'
import { temporaryDirectory } from './fixture.mjs'

const inventory = [
    'context-list',
    'context-read',
    'context-search',
    'context-compact',
    'call',
    'call-batch',
    'batch',
    'view-list',
    'view-read',
    'view-search',
    'view-match',
    'spawn',
    'kill',
    'send',
    'wait',
    'review',
    'submit',
    'ability-list',
    'ability-require',
    'ability-append',
    'ability-revoke',
    'ability-decide',
    'knowledge-read',
    'knowledge-update',
    'todos',
]

test('workspace lifecycle belongs to the user API even when a kernel batches requests', async (t) => {
    const attempts = [
        'workspace-create',
        'workspace-fork',
        'workspace-list',
        'workspace-merge',
        'fork-knowledge',
        'workspace.create',
    ].map((name) => ({ name, args: { id: 'other' } }))
    attempts.push({ name: 'spawn', args: { preset: 'worker', prompt: 'work', fork: 'other' } })
    const runtime = await createRuntime({
        directory: temporaryDirectory(t),
        /** Check the full model surface and attempt removed operations. */
        executor: async ({ tools, task, results }) => {
            assert.deepEqual(tools.map((tool) => tool.name).sort(), [...inventory].sort())
            if (task.rounds === 1) {
                return { calls: [{ name: 'batch', args: { calls: attempts, stop_on_error: false } }] }
            }
            const items = results[0].result.results
            assert.equal(items.length, attempts.length)
            assert(items.every((item) => !item.success && !item.error.message.includes('Skipped')))
            assert.match(items.at(-1).error.message, /fork/)
            return { content: 'finished' }
        },
    })
    const api = await createApi(runtime, 'work')
    const outcome = await runtime.wait(await runtime.start('work', 'check boundaries'))
    assert.equal(outcome.status, 'accepted', outcome.error)
    assert.deepEqual(await api.dispatch('workspace.list', {}), ['work'])
    await api.dispatch('workspace.create', { workspace_id: 'other' })
    await api.dispatch('workspace.fork', { destination: 'copy' })
    assert.deepEqual(await api.dispatch('workspace.merge', { source: 'copy' }), {
        changes: [],
        conflicts: [],
    })
    await api.close()
})

test('only call and call-batch reach granted tools and each step checks access', async (t) => {
    const read = { name: 'fs.read', args: { workspace: 'current', path: 'note' } }
    const runtime = await createRuntime({
        directory: temporaryDirectory(t),
        /** Attempt a direct action, then exercise both ability envelopes. */
        executor: async ({ tools, task, results }) => {
            assert(!tools.some((tool) => tool.name === read.name))
            if (task.rounds === 1) {
                return { calls: [read] }
            }
            if (task.rounds === 2) {
                assert.equal(results[0].code, 'NOT_FOUND')
                return { calls: [{ name: 'call', args: read }] }
            }
            if (task.rounds === 3) {
                assert.equal(results[0].result.content, 'hello')
                return {
                    calls: [
                        {
                            name: 'call-batch',
                            args: {
                                stop_on_error: false,
                                calls: [
                                    read,
                                    { name: 'workspace.create' },
                                    { name: 'todos' },
                                    { name: 'fs.lock', args: { path: 'note' } },
                                    read,
                                ],
                            },
                        },
                    ],
                }
            }
            const items = results[0].result.results
            assert.deepEqual(
                items.map((item) => item.success),
                [true, false, false, false, true],
            )
            assert.equal(items[3].error.code, 'DENIED')
            assert.equal(items[4].result.content, 'hello')
            assert.notEqual(items[0].call_id, items[4].call_id)
            return { content: 'finished' }
        },
    })
    runtime.catalog.register(filesystem(runtime.storage))
    await runtime.storage.create('work')
    await writeFile(await runtime.storage.file('work', 'note'), 'hello')
    const outcome = await runtime.wait(await runtime.start('work', 'read', ['fs.read.workspace']))
    assert.equal(outcome.status, 'accepted', outcome.error)
})
