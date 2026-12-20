import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from 'mixia-core'
import { z } from 'zod'
import { createApi } from '../packages/apps/mixia-cli/dist/api/index.js'
import { temporaryDirectory } from './fixture.mjs'

/** Build a single tool-call response for scripted runtime tests. */
const call = (name, args = {}) => ({ calls: [{ name, args }] })
const done = { deliverable: { summary: 'finished', artifacts: [], verification: [], remaining_issues: [] } }

test('compaction preserves private originals, bounded recall and session recovery', async (t) => {
    const directory = temporaryDirectory(t)
    let source
    const prior = Array.from({ length: 10 }, (_, i) => ({
        role: 'user',
        content: 'hidden-' + i + 'x'.repeat(2200),
    }))
    const runtime = await createRuntime({
        directory,
        persist: true,
        limits: { contextChars: 21000 },
        /** Drive compaction, search, and bounded recall across three scripted rounds. */
        executor: async ({ task, messages, results }) => {
            const blocks = messages.flatMap((m) => m.content)
            assert(blocks.some((b) => b.type === 'text' && b.text === 'current prompt'))
            if (task.rounds === 1) {
                assert(blocks.some((b) => b.type === 'summary'))
                return call('context-search', { text: 'hidden-0', direction: 'forward' })
            }
            if (task.rounds === 2) {
                source = results[0].result.records[0].id
                return call('context-read', { message_id: source, limit: 80 })
            }
            assert.equal(results[0].result.next, 80)
            assert(results[0].result.content.includes('hidden-0'))
            assert(blocks.some((b) => b.type === 'tool_result' && b.result?.content?.includes('hidden-0')))
            return done
        },
    })
    await runtime.storage.create('work')
    const tid = await runtime.start('work', 'current prompt', [], prior)
    assert.throws(() => runtime.removeHistory(tid), { code: 'BUSY' })
    const result = await runtime.wait(tid)
    assert.equal(result.status, 'accepted', result.error)
    const api = await createApi(runtime, 'work')
    const counts = api.dispatch('context.compact', { tid, target_tokens: 500 })
    assert(counts.compressed_records >= 8)
    assert(!JSON.stringify(api.dispatch('task.report', { kernel_tid: tid })).includes('hidden-0'))
    const reopened = await createRuntime({
        directory,
        persist: true,
        /** Return a plain assistant reply after resuming the persisted session. */
        executor: async () => ({ content: 'restored' }),
    })
    const saved = reopened.archive.load(tid)
    assert.equal(saved.history[0].id, source)
    assert.equal(saved.history[0].content[0].text, prior[0].content)
    assert(saved.through > 0)
    const client = await createApi(reopened, 'work')
    const resumed = await client.dispatch('session.resume', { tid, prompt: 'continue', abilities: [] })
    assert.equal((await reopened.wait(resumed.tid)).status, 'accepted')
    client.dispatch('history.delete', { kernel_tid: tid })
    assert(!reopened.archive.sessions().some((item) => item.tid === tid))
})

test('worker and ability recall stay scoped and honor revoked grants', async (t) => {
    let privateId, protectedId
    /** Spawn a worker with the probe ability and accept its submitted deliverable. */
    function parent(task, messages, results) {
        privateId ??= messages.find((m) => m.role === 'user').id
        if (task.rounds === 1) {
            return call('spawn', { preset: 'common', prompt: 'child', abilities: ['probe'] })
        }
        if (task.rounds === 2) {
            return call('wait', { tids: [results[0].result.tid], mode: 'all' })
        }
        assert.equal(results[0].result[0].status, 'submitted')
        return { ...done, accept: [results[0].result[0].tid] }
    }
    const runtime = await createRuntime({
        directory: temporaryDirectory(t),
        /** Verify child recall honors scope boundaries and revoked ability grants. */
        executor: async ({ task, messages, results }) => {
            if (!task.parent_tid) {
                return parent(task, messages, results)
            }
            if (task.rounds === 1) {
                return call('call', { name: 'probe.read' })
            }
            if (task.rounds === 2) {
                assert.equal(results[0].result, 'protected value')
                protectedId = messages.find((m) => m.role === 'tool').id
                runtime.revoke(task.tid, ['probe.read'])
                return call('context-read', { message_id: protectedId })
            }
            assert.equal(results[0].code, 'NOT_FOUND')
            assert(!JSON.stringify(messages).includes('protected value'))
            if (task.rounds === 3) {
                return call('context-read', { message_id: privateId })
            }
            return done
        },
    })
    runtime.catalog.register({
        id: 'probe',
        description: 'Check scope',
        abilities: [{ id: 'probe.read', description: 'Read' }],
        tools: [
            {
                name: 'probe.read',
                description: 'Read',
                parameters: z.strictObject({}),
                grants: [['probe.read']],
                /** Require the probe.read ability for every invocation. */
                requires: () => ['probe.read'],
                /** Confirm restricted history access and return a protected value. */
                execute(_, ctx) {
                    assert.equal(ctx.history.read(privateId), undefined)
                    assert.equal(ctx.history.remove, undefined)
                    assert(ctx.context.compact().before_tokens > 0)
                    return 'protected value'
                },
            },
        ],
    })
    const id = await runtime.start(await runtime.storage.create('work'), 'parent', ['probe'])
    const result = await runtime.wait(id)
    assert.equal(result.status, 'accepted', result.error)
})
