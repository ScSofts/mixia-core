import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { createRuntime } from 'mixia-core'
import { filesystem } from 'mixia-fs'
import { z } from 'zod'
import { createApi } from '../packages/apps/mixia-cli/dist/api/index.js'
import { temporaryDirectory } from './fixture.mjs'

/** Build a single tool-call response for scripted runtime tests. */
const call = (name, args = {}) => ({ calls: [{ name, args }] })
const done = { deliverable: { summary: 'done', artifacts: [], verification: [], remaining_issues: [] } }

test('file-backed views access full files beyond the initial page with positional reads and streaming scans', async (t) => {
    const lines = Array.from({ length: 350 }, (_, i) => `line-${i + 1} ${'x'.repeat(24)} value=${i + 1}`)
    lines[339] = 'export function handleSeed() { return "🌱" }'
    lines[345] = 'const marker = "NEEDLE-ALPHA"'
    const body = lines.join('\n') + '\n'

    let fileCallId
    let listCallId
    let readOffset
    let next

    /** Drive fs.read, full-file view-match, view-search, view-read, offset paging and non-fs limiting. */
    function step(task, results) {
        if (task.rounds === 1) {
            return call('call', { name: 'fs.read', args: { workspace: 'current', path: 'big.ts' } })
        }
        if (task.rounds === 2) {
            const first = results[0].result
            assert.equal(first.truncated, true)
            assert.equal(first.revision, undefined)
            assert(first.next < body.length)
            next = first.next
            fileCallId = first.call_id
            return call('view-match', {
                call_id: fileCallId,
                pattern: 'export function (\\w+)',
                context_lines: 1,
            })
        }
        if (task.rounds === 3) {
            const matched = results[0].result
            assert.equal(matched.total_matches, 1)
            assert.equal(matched.matches[0].line, 340)
            assert.deepEqual(matched.matches[0].groups, ['handleSeed'])
            assert.equal(matched.matches[0].before.length, 1)
            assert.equal(matched.matches[0].after.length, 1)
            return call('view-search', { call_id: fileCallId, query: 'needle-alpha', limit: 1 })
        }
        if (task.rounds === 4) {
            const searched = results[0].result
            assert.equal(searched.total_matches, 1)
            assert.equal(searched.matches[0].line, 346)
            return call('view-read', { call_id: fileCallId, line: 340, max_lines: 15 })
        }
        if (task.rounds === 5) {
            const page = results[0].result
            assert.equal(page.start_line, 340)
            assert.equal(page.end_line, 350)
            assert.equal(page.total_lines, 350)
            assert.equal(page.truncated, false)
            assert.equal(page.next_offset, null)
            assert(page.content.includes('🌱'))
            readOffset = page.offset
            return call('view-read', { call_id: fileCallId, offset: readOffset, max_lines: 1 })
        }
        if (task.rounds === 6) {
            const positional = results[0].result
            assert.equal(positional.offset, readOffset)
            assert.equal(positional.start_line, null)
            assert.equal(positional.content, lines[339] + '\n')
            assert.equal(positional.truncated, true)
            return call('call', {
                name: 'fs.read',
                args: { workspace: 'current', path: 'big.ts', offset: next },
            })
        }
        if (task.rounds === 7) {
            assert.equal(results[0].result.offset, next)
            assert.notEqual(results[0].result.call_id, fileCallId)
            return call('view-match', { call_id: fileCallId, pattern: '[unclosed' })
        }
        if (task.rounds === 8) {
            assert.equal(results[0].code, 'INVALID')
            return call('call', { name: 'bulk.dump' })
        }
        if (task.rounds === 9) {
            assert.equal(results[0].result.truncated, true)
            listCallId = results[0].result.call_id
            return call('view-search', { call_id: listCallId, query: 'item-499' })
        }
        assert.equal(results[0].result.total_matches, 1)
        return done
    }

    const runtime = await createRuntime({
        directory: temporaryDirectory(t),
        /** Run scripted rounds asserting tool-result limiting and view syscall behavior. */
        executor: async ({ task, results }) => step(task, results),
    })
    runtime.catalog.register(filesystem(runtime.storage))
    runtime.catalog.register({
        id: 'bulk',
        description: 'Return large structured arrays',
        abilities: [{ id: 'bulk.dump', description: 'Dump items' }],
        tools: [
            {
                name: 'bulk.dump',
                description: 'Dump 500 JSON entries',
                parameters: z.strictObject({}),
                grants: [['bulk.dump']],
                /** Require bulk.dump grant. */
                requires: () => ['bulk.dump'],
                /** Return a large JSON array exceeding the default 300-line / 8192-byte limit. */
                execute: () => Array.from({ length: 500 }, (_, i) => ({ id: `item-${i}`, ok: true })),
            },
        ],
    })

    const workspace = await runtime.storage.create('work')
    await writeFile(await runtime.storage.file(workspace, 'big.ts'), body)
    const tid = await runtime.start(workspace, 'inspect big file', ['fs.read.workspace', 'bulk.dump'])
    const outcome = await runtime.wait(tid)
    assert.equal(outcome.status, 'accepted', outcome.error)
})

test('persisted views reload after RAM cache eviction, honor revocation, isolate tasks and survive resume', async (t) => {
    const directory = temporaryDirectory(t)
    let firstCallId
    let workerTid

    /** Register the protected probe pack used to test persistence and revocation. */
    function registerProbe(rt) {
        rt.catalog.register({
            id: 'probe',
            description: 'Protected probe output',
            abilities: [{ id: 'probe.read', description: 'Read secret payload' }],
            tools: [
                {
                    name: 'probe.read',
                    description: 'Return a large protected payload',
                    parameters: z.strictObject({ tag: z.string() }),
                    grants: [['probe.read']],
                    /** Require probe.read ability. */
                    requires: () => ['probe.read'],
                    /** Emit a payload larger than the test max_bytes and max_store_bytes thresholds. */
                    execute: ({ tag }) => `${tag}:` + 'x'.repeat(700) + `:END-${tag}`,
                },
            ],
        })
    }

    /** Script worker turns verifying foreign call_id isolation. */
    function runWorker(task, results) {
        if (task.rounds === 1) {
            return call('view-read', { call_id: firstCallId })
        }
        assert.equal(results[0].code, 'NOT_FOUND')
        return done
    }

    /** Script parent and child turns verifying disk reload, task isolation and revocation. */
    function runTurn(rt, task, results) {
        if (task.parent_tid) {
            return runWorker(task, results)
        }
        if (task.rounds === 1) {
            return call('call', { name: 'probe.read', args: { tag: 'FIRST' } })
        }
        if (task.rounds === 2) {
            assert.equal(results[0].result.truncated, true)
            firstCallId = results[0].result.call_id
            return call('call', { name: 'probe.read', args: { tag: 'SECOND' } })
        }
        if (task.rounds === 3) {
            return call('view-search', { call_id: firstCallId, query: 'END-FIRST' })
        }
        if (task.rounds === 4) {
            assert.equal(results[0].result.total_matches, 1)
            return call('spawn', {
                preset: 'common',
                prompt: 'try reading parent view',
                abilities: ['probe.read'],
            })
        }
        if (task.rounds === 5) {
            workerTid = results[0].result.tid
            return call('wait', { tids: [workerTid], mode: 'all' })
        }
        if (task.rounds === 6) {
            rt.revoke(task.tid, ['probe.read'])
            return call('view-read', { call_id: firstCallId })
        }
        assert.equal(results[0].code, 'NOT_FOUND')
        return { ...done, accept: [workerTid] }
    }

    const runtime = await createRuntime({
        directory,
        persist: true,
        context: { view: { max_bytes: 256, max_lines: 50, max_store_bytes: 900 } },
        /** Delegate each turn to the scripted parent/worker handler. */
        executor: async ({ task, results }) => runTurn(runtime, task, results),
    })
    registerProbe(runtime)
    await runtime.storage.create('work')

    const tid = await runtime.start('work', 'persist views', ['probe.read'])
    const outcome = await runtime.wait(tid)
    assert.equal(outcome.status, 'accepted', outcome.error)

    const reopened = await createRuntime({
        directory,
        persist: true,
        context: { view: { max_bytes: 256, max_lines: 50, max_store_bytes: 900 } },
        /** Verify the resumed kernel can inspect recovered views when granted probe.read. */
        executor: async ({ task, results }) => {
            if (task.rounds === 1) {
                return call('view-search', { call_id: firstCallId, query: 'END-FIRST' })
            }
            assert.equal(results[0].result.total_matches, 1)
            return done
        },
    })
    registerProbe(reopened)

    const client = await createApi(reopened, 'work')
    const resumed = await client.dispatch('session.resume', {
        tid,
        prompt: 'inspect prior view',
        abilities: ['probe.read'],
    })
    const resumedResult = await reopened.wait(resumed.tid)
    assert.equal(resumedResult.status, 'accepted', resumedResult.error)

    client.dispatch('history.delete', { kernel_tid: tid })
    assert(!reopened.archive.sessions().some((item) => item.tid === tid))
})
