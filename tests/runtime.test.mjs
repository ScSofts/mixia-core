import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRuntime } from 'mixia-core'
import { createApi } from '../packages/apps/mixia-cli/dist/api/index.js'
import { temporaryDirectory } from './fixture.mjs'

test('a worker can submit and be accepted with a single inference slot', async (t) => {
    const deliverable = { summary: 'done', artifacts: [], verification: [], remaining_issues: [] }
    const runtime = await createRuntime({
        directory: temporaryDirectory(t),
        limits: { concurrency: 1, perModel: 1, rounds: 5 },
        /** Script a kernel that delegates to a worker, waits, and accepts its result. */
        executor: async ({ task, results }) => {
            if (task.parent_tid) {
                return { deliverable }
            }
            if (task.rounds === 1) {
                return { calls: [{ name: 'spawn', args: { preset: 'common', prompt: 'private work' } }] }
            }
            if (task.rounds === 2) {
                return { calls: [{ name: 'wait', args: { tids: [results[0].result.tid], mode: 'all' } }] }
            }
            return { accept: [results[0].result[0].tid], content: 'reviewed' }
        },
    })
    const api = await createApi(runtime, 'work')
    const { tid } = await api.dispatch('kernel.start', { prompt: 'private request', abilities: [] })
    const outcome = await api.dispatch('task.wait', { tid })
    assert.equal(outcome.status, 'accepted')
    const report = api.dispatch('task.report', { kernel_tid: tid })
    assert.deepEqual(
        report.tasks.map((task) => task.status),
        ['accepted', 'accepted'],
    )
    assert.equal(JSON.stringify(report).includes('private'), false)
})

test('invalid request parameters cannot start a task or grant approval', async (t) => {
    const runtime = await createRuntime({ directory: temporaryDirectory(t) })
    const api = await createApi(runtime, 'work')
    assert.throws(() => api.dispatch('kernel.start', { prompt: 'work', extra: true }), { code: 'INVALID' })
    assert.throws(() => api.dispatch('permission.request.decide', { request_id: 'id', approve: 'false' }), {
        code: 'INVALID',
    })
    assert.ok(Array.isArray(api.dispatch('worker.preset.list', {})))
    assert.ok(Array.isArray(api.dispatch('permission.request.list', {})))
    assert.equal(typeof (await api.dispatch('workspace.knowledge.read', {})).revision, 'string')
    const removed = [
        'worker.pool',
        'worker.resize',
        'worker.list',
        'workspace.knowledge',
        'permission.list',
        'permission.decide',
    ]
    removed.forEach((name) => assert.throws(() => api.dispatch(name, {}), { code: 'UNKNOWN_METHOD' }))
    assert.deepEqual(runtime.tree(), [])
})
