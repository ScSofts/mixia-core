import assert from 'node:assert/strict'
import { test } from 'node:test'
import process from 'node:process'
import { URL } from 'node:url'
import { createRuntime, defaults, processAgents } from 'mixia-core'
import { filesystem } from 'mixia-fs'
import { createScheduler } from '../packages/core/mixia-core/dist/scheduler/admission.js'
import { createApi } from '../packages/apps/mixia-cli/dist/api/index.js'
import { temporaryDirectory } from './fixture.mjs'

const kernelFixture = new URL('./fixtures/kernel.mjs', import.meta.url)
const workerFixture = new URL('./fixtures/worker.mjs', import.meta.url)

test(
    'a single slot rotates across queued kernel families and skips cancelled work',
    { timeout: 5000 },
    async () => {
        const order = []
        const scheduler = createScheduler(
            { ...defaults, workers: 1, concurrency: 1 },
            ({ tid }) => ({
                /** Observe dispatch without consuming provider capacity. */
                execute: async () => order.push(tid),
                /** Simulate immediate process exit. */
                close: async () => undefined,
            }),
            assert.fail,
        )
        /** Build only the scheduling fields used by admission. */
        function task(tid) {
            return {
                task: { tid, parent_tid: tid[0], kernel_tid: tid[0] },
                model: 'shared',
                controller: new globalThis.AbortController(),
            }
        }
        /** Run one turn and return the worker before teardown. */
        async function run(s) {
            const turn = await scheduler.acquire(s)
            await turn.execute()
            turn.release()
            await scheduler.close(s.task.tid)
        }
        const work = ['a1', 'a2', 'a3', 'b1', 'c1', 'b2'].map((tid) => run(task(tid)))
        const cancelled = task('d1')
        const rejection = assert.rejects(run(cancelled), { code: 'CANCELLED' })
        cancelled.controller.abort()
        await Promise.all([...work, rejection])
        assert.deepEqual(order, ['a1', 'b1', 'c1', 'a2', 'b2', 'a3'])
    },
)

/** Create a runtime backed by separate kernel and reusable worker processes. */
async function isolated(t, ms = 20000, extraLimits = {}) {
    const runtime = await createRuntime({
        directory: temporaryDirectory(t),
        limits: { workers: 1, rounds: 10, ...extraLimits },
        processAgents: processAgents({
            kernel: kernelFixture,
            worker: workerFixture,
            settings: {},
            deadlineMs: ms,
        }),
    })
    runtime.catalog.register(filesystem(runtime.storage))
    const api = await createApi(runtime, 'work')
    t.after(async () => {
        await api.close()
        await runtime.close()
    })
    return { runtime, api }
}

test(
    'one reusable worker process handles five nested delegations while kernels run in dedicated processes',
    { timeout: 60000 },
    async (t) => {
        const { runtime, api } = await isolated(t)
        const { tid } = await api.dispatch('kernel.start', { prompt: '5', abilities: [] })
        const result = await runtime.wait(tid)
        assert.equal(result.status, 'accepted', result.error)
        const pids = JSON.parse(result.deliverable.summary)
        assert.equal(pids.length, 6)
        const [kernelPid, ...workerPids] = pids
        assert.notEqual(kernelPid, process.pid)
        assert.equal(new Set(workerPids).size, 1)
        assert.notEqual(workerPids[0], kernelPid)
        assert.notEqual(workerPids[0], process.pid)
        assert.deepEqual(
            runtime.tree(tid).map((item) => item.status),
            Array(6).fill('accepted'),
        )
        assert.deepEqual(api.dispatch('worker.pool.status', {}), { maximum: 1, busy: 0, allocated: 1 })
    },
)

test(
    'idle worker reuse replaces conversation context and ability permissions and runs local context recall',
    { timeout: 60000 },
    async (t) => {
        const { runtime, api } = await isolated(t)
        const { tid } = await api.dispatch('kernel.start', {
            prompt: 'reuse-check',
            abilities: ['fs.read.workspace'],
        })
        const result = await runtime.wait(tid)
        assert.equal(result.status, 'accepted', result.error)
        const report = JSON.parse(result.deliverable.summary)
        assert.notEqual(report.kernelPid, process.pid)
        assert.equal(report.first.pid, report.second.pid)
        assert.notEqual(report.first.pid, report.kernelPid)
        assert.deepEqual(report.first.abilities, ['fs.read.workspace'])
        assert.ok(report.first.abilityTools.includes('fs.read'))
        assert.deepEqual(report.second.abilities, [])
        assert.deepEqual(report.second.abilityTools, [])
        assert.equal(report.second.leakedSecretA, false)
        assert.equal(report.second.denied, 'DENIED')

        const ctx = await api.dispatch('kernel.start', { prompt: 'context-check', abilities: [] })
        const ctxResult = await runtime.wait(ctx.tid)
        assert.equal(ctxResult.status, 'accepted', ctxResult.error)
        const ctxReport = JSON.parse(ctxResult.deliverable.summary)
        assert.notEqual(ctxReport.pid, process.pid)
        assert.ok(ctxReport.records >= 1)
    },
)

test(
    'a kernel exit and a worker exit spare unrelated kernels and the next assignment',
    { timeout: 60000 },
    async (t) => {
        const { runtime, api } = await isolated(t)
        const ids = await Promise.all(
            ['crash', 'delegate-crash', '1', 'malformed', 'exit-waiting'].map((prompt) =>
                api.dispatch('kernel.start', { prompt, abilities: [] }),
            ),
        )
        const outcomes = await Promise.all(ids.map(({ tid }) => runtime.wait(tid)))
        assert.equal(outcomes[0].error_code, 'AGENT_EXIT')
        assert.equal(outcomes[1].status, 'accepted')
        assert.equal(runtime.tree(ids[1].tid)[1].error_code, 'AGENT_EXIT')
        assert.equal(outcomes[2].status, 'accepted')
        assert.equal(JSON.parse(outcomes[2].deliverable.summary).length, 2)
        assert.equal(outcomes[3].error_code, 'AGENT_PROTOCOL')
        assert.equal(outcomes[4].error_code, 'AGENT_EXIT')
        assert.equal(runtime.tree(ids[4].tid)[1].status, 'cancelled')
        assert.equal(api.dispatch('server.heartbeat', {}).active_tasks, 0)
    },
)

test(
    'the supervisor terminates overdue decisions and drains explicit cancellation',
    { timeout: 15000 },
    async (t) => {
        const { runtime, api } = await isolated(t, 1500)
        const first = await api.dispatch('kernel.start', { prompt: 'hang', abilities: [] })
        assert.equal((await runtime.wait(first.tid)).error_code, 'TIMEOUT')
        const second = await api.dispatch('kernel.start', { prompt: 'hang', abilities: [] })
        await runtime.cancel(second.tid)
        assert.equal((await runtime.wait(second.tid)).status, 'cancelled')
    },
)

test(
    'resizing admits a queued family then drains busy slots without cancelling their turns',
    { timeout: 10000 },
    async (t) => {
        const gate = Promise.withResolvers()
        const first = Promise.withResolvers()
        const second = Promise.withResolvers()
        const runtime = await createRuntime({
            directory: temporaryDirectory(t),
            limits: { workers: 1 },
            /** Start one worker per kernel and block both until the resize completes. */
            executor: async ({ task, results }) => {
                if (task.parent_tid) {
                    const ready = task.prompt === 'a' ? first : second
                    ready.resolve()
                    await gate.promise
                    return {
                        deliverable: { summary: 'ok', artifacts: [], verification: [], remaining_issues: [] },
                    }
                }
                if (task.rounds === 1) {
                    return { calls: [{ name: 'spawn', args: { preset: 'common', prompt: task.prompt } }] }
                }
                if (task.rounds === 2) {
                    return { calls: [{ name: 'wait', args: { tids: [results[0].result.tid], mode: 'all' } }] }
                }
                return { accept: [results[0].result[0].tid], content: 'complete' }
            },
        })
        const api = await createApi(runtime, 'work')
        t.after(async () => {
            gate.resolve()
            await api.close()
            await runtime.close()
        })
        const a = await runtime.start('work', 'a')
        await first.promise
        const b = await runtime.start('work', 'b')
        assert.throws(() => api.dispatch('worker.pool.resize', { maximum: 0 }), { code: 'INVALID' })
        api.dispatch('worker.pool.resize', { maximum: 2 })
        await second.promise
        assert.deepEqual(api.dispatch('worker.pool.resize', { maximum: 1 }), {
            maximum: 1,
            allocated: 2,
            busy: 2,
        })
        gate.resolve()
        const results = await Promise.all([runtime.wait(a), runtime.wait(b)])
        assert.deepEqual(
            results.map((result) => result.status),
            ['accepted', 'accepted'],
        )
        assert.equal(runtime.workerPool.status().allocated, 0)
    },
)

test(
    'invalid model responses retain their provider code and runtime shutdown closes idle workers',
    { timeout: 20000 },
    async (t) => {
        const { runtime } = await isolated(t)
        const invalid = await runtime.start('work', 'invalid-model')
        assert.equal((await runtime.wait(invalid)).error_code, 'PROVIDER')
        const active = await runtime.start('work', 'hang')
        const shutdown = runtime.close()
        assert.equal(runtime.close(), shutdown)
        await shutdown
        assert.equal((await runtime.wait(active)).status, 'cancelled')
        assert.equal(runtime.workerPool.status().allocated, 0)
        await assert.rejects(runtime.start('work', '0'), { code: 'CANCELLED' })
    },
)

test('a missing kernel module fails the task and permits shutdown', { timeout: 15000 }, async (t) => {
    const runtime = await createRuntime({
        directory: temporaryDirectory(t),
        processAgents: processAgents({
            kernel: new URL('./fixtures/missing-kernel.mjs', import.meta.url),
            worker: workerFixture,
            settings: {},
            deadlineMs: 10000,
        }),
    })
    t.after(runtime.close)
    await runtime.storage.create('work')
    const id = await runtime.start('work', '0')
    assert.equal((await runtime.wait(id)).error_code, 'AGENT_EXIT')
    await runtime.close()
})
