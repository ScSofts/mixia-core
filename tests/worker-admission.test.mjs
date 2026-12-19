import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaults } from 'mixia-core'
import { createScheduler } from '../packages/core/mixia-core/dist/scheduler/admission.js'

/** Use the first character as the kernel ID and longer IDs for worker tasks. */
function state(tid) {
    return {
        task: { tid, parent_tid: tid.length > 1 ? tid[0] : undefined, kernel_tid: tid[0] },
        model: 'shared',
        controller: new globalThis.AbortController(),
    }
}

/** Observe retirement order and hold selected process exits behind a test gate. */
function pool(workers, close = async () => undefined) {
    const closed = []
    const errors = []
    const scheduler = createScheduler(
        { ...defaults, workers },
        ({ tid }) => ({
            /** Return the admitted identity to distinguish competing families. */
            execute: async () => tid,
            /** Record when shutdown begins, before its completion is acknowledged. */
            close: async () => {
                closed.push(tid)
                await close(tid)
            },
        }),
        (s, error) => errors.push([s.task.tid, error.code]),
    )
    return { ...scheduler, closed, errors }
}

for (const idleFirst of [true, false]) {
    test(
        `shrink reclaims slot zero when idle ${idleFirst ? 'before' : 'after'} resize`,
        { timeout: 3000 },
        async () => {
            const scheduler = pool(2)
            const low = state('a1')
            const first = await scheduler.acquire(low)
            const second = await scheduler.acquire(state('b1'))
            if (idleFirst) {
                first.release()
            }
            scheduler.workers.resize(1)
            if (!idleFirst) {
                first.release()
            }
            const next = scheduler.acquire(low)
            await new Promise((resolve) => globalThis.setImmediate(resolve))
            assert.deepEqual(scheduler.closed, ['a1'])
            assert.deepEqual(scheduler.workers.status(), { maximum: 1, busy: 1, allocated: 1 })
            second.release()
            ;(await next).release()
            await scheduler.close('a1')
        },
    )
}

test('a high slot remains reusable when the lower slot has closed', async () => {
    const scheduler = pool(2)
    const low = await scheduler.acquire(state('a1'))
    const high = await scheduler.acquire(state('b1'))
    low.release()
    await scheduler.close('a1')
    scheduler.workers.resize(1)
    high.release()
    assert.equal(scheduler.workers.status().allocated, 1)
    const again = await scheduler.acquire(state('b1'))
    assert.deepEqual(scheduler.closed, ['a1'])
    again.release()
    await scheduler.close('b1')
})

test(
    'a kernel turn during eviction preserves the waiting worker family priority',
    { timeout: 3000 },
    async () => {
        const gate = Promise.withResolvers()
        const scheduler = pool(1, () => gate.promise)
        const initial = await scheduler.acquire(state('a1'))
        initial.release()
        const b = scheduler.acquire(state('b1'))
        const a = scheduler.acquire(state('a2'))
        const kernel = await scheduler.acquire(state('b'))
        gate.resolve()
        const first = await Promise.race([a, b])
        assert.equal(await first.execute(), 'b1')
        first.release()
        ;(await a).release()
        kernel.release()
        await Promise.all(['a2', 'b'].map(scheduler.close))
    },
)

test('parallel retirements return capacity even when cleanup rejects', { timeout: 3000 }, async () => {
    const gate = Promise.withResolvers()
    const scheduler = pool(2, async (tid) => {
        await gate.promise
        if (tid === 'a1') {
            throw new Error('cleanup failed')
        }
    })
    const turns = await Promise.all(['a1', 'a2'].map((id) => scheduler.acquire(state(id))))
    turns.forEach((turn) => turn.release())
    const next = Promise.all(['b1', 'c1'].map((id) => scheduler.acquire(state(id))))
    await Promise.resolve()
    assert.deepEqual(scheduler.closed.sort(), ['a1', 'a2'])
    gate.resolve()
    ;(await next).forEach((turn) => turn.release())
    assert.deepEqual(scheduler.errors, [['a1', 'AGENT_FAILED']])
    await Promise.all(['b1', 'c1'].map(scheduler.close))
    assert.equal(scheduler.workers.status().allocated, 0)
})
