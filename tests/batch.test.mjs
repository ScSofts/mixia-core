import assert from 'node:assert/strict'
import { test } from 'node:test'
import { unlink, writeFile } from 'node:fs/promises'
import { createRuntime } from 'mixia-core'
import { filesystem } from 'mixia-fs'
import { createApi } from '../packages/apps/mixia-cli/dist/api/index.js'
import { temporaryDirectory } from './fixture.mjs'

/** Build a single tool-call response for scripted runtime tests. */
const call = (name, args = {}) => ({ calls: [{ name, args }] })
const done = { deliverable: { summary: 'done', artifacts: [], verification: [], remaining_issues: [] } }

test('batch reads the start and finish lines in one tool call and enforces conflict and stop_on_error', async (t) => {
    const lines = Array.from({ length: 350 }, (_, i) => `line-${i + 1} ${'y'.repeat(24)} end=${i + 1}`)
    const body = lines.join('\n') + '\n'
    let fileCallId
    let filePath
    let runtime

    /** Drive initial fs.read, batched start/finish line reads, mutation conflict and revocation. */
    async function step(task, results) {
        if (task.rounds === 1) {
            return call('call', { name: 'fs.read', args: { workspace: 'current', path: 'log.txt' } })
        }
        if (task.rounds === 2) {
            const initial = results[0].result
            assert.equal(initial.truncated, true)
            fileCallId = initial.call_id
            return call('batch', {
                calls: [
                    { name: 'view-read', args: { call_id: fileCallId, line: 1, max_lines: 1 } },
                    { name: 'view-read', args: { call_id: fileCallId, line: 350, max_lines: 1 } },
                ],
            })
        }
        if (task.rounds === 3) {
            const batch = results[0].result.results
            assert.equal(batch.length, 2)
            assert.equal(batch[0].success, true)
            assert.equal(batch[0].result.start_line, 1)
            assert.equal(batch[0].result.content, lines[0] + '\n')
            assert.equal(batch[1].success, true)
            assert.equal(batch[1].result.start_line, 350)
            assert.equal(batch[1].result.total_lines, 350)
            assert.equal(batch[1].result.content, lines[349] + '\n')
            assert.equal(batch[1].result.truncated, false)
            await writeFile(filePath, body + 'appended-line\n')
            return call('batch', {
                calls: [
                    { name: 'view-search', args: { call_id: fileCallId, query: 'end=350' } },
                    { name: 'view-read', args: { call_id: fileCallId, line: 1, max_lines: 1 } },
                ],
            })
        }
        if (task.rounds === 4) {
            const halted = results[0].result.results
            assert.equal(halted[0].success, false)
            assert.equal(halted[0].error.code, 'CONFLICT')
            assert.equal(halted[1].success, false)
            assert.match(halted[1].error.message, /Skipped/)
            return call('batch', {
                stop_on_error: false,
                calls: [
                    { name: 'view-match', args: { call_id: fileCallId, pattern: 'end=350' } },
                    { name: 'batch', args: { calls: [{ name: 'view-list' }] } },
                    { name: 'context-read', args: {} },
                    { name: 'view-list', args: {} },
                ],
            })
        }
        if (task.rounds === 5) {
            const continued = results[0].result.results
            assert.equal(continued[0].error.code, 'CONFLICT')
            assert.equal(continued[1].error.code, 'INVALID')
            assert.equal(continued[2].error.code, 'INVALID')
            assert.equal(continued[3].success, true)
            assert(continued[3].result.views.some((view) => view.call_id === fileCallId))
            runtime.revoke(task.tid, ['fs.read.workspace'])
            return call('batch', {
                stop_on_error: false,
                calls: [
                    { name: 'view-read', args: { call_id: fileCallId, line: 1, max_lines: 1 } },
                    { name: 'context-search', args: { text: 'yyyyyyyyyyyyyyyyyyyyyyyy' } },
                ],
            })
        }
        const revoked = results[0].result.results
        assert.equal(revoked[0].success, false)
        assert.equal(revoked[0].error.code, 'NOT_FOUND')
        assert.equal(revoked[1].success, true)
        assert(revoked[1].result.records.every((record) => record.role !== 'tool'))
        return done
    }

    runtime = await createRuntime({
        directory: temporaryDirectory(t),
        /** Run scripted batch and version-conflict assertions. */
        executor: ({ task, results }) => step(task, results),
    })
    runtime.catalog.register(filesystem(runtime.storage))
    const workspace = await runtime.storage.create('work')
    filePath = await runtime.storage.file(workspace, 'log.txt')
    await writeFile(filePath, body)
    const tid = await runtime.start(workspace, 'read bounds in batch', ['fs.read.workspace'])
    const outcome = await runtime.wait(tid)
    assert.equal(outcome.status, 'accepted', outcome.error)
})

test('persisted file views survive session resume while unchanged and return CONFLICT after deletion', async (t) => {
    const directory = temporaryDirectory(t)
    const lines = Array.from({ length: 320 }, (_, i) => `row-${i + 1} ${'z'.repeat(30)}`)
    const body = lines.join('\n') + '\n'
    let fileCallId

    const first = await createRuntime({
        directory,
        persist: true,
        /** Capture a persisted file-backed view call_id from fs.read. */
        executor: async ({ task, results }) => {
            if (task.rounds === 1) {
                return call('call', { name: 'fs.read', args: { workspace: 'current', path: 'data.txt' } })
            }
            fileCallId = results[0].result.call_id
            return done
        },
    })
    first.catalog.register(filesystem(first.storage))
    const workspace = await first.storage.create('work')
    const filePath = await first.storage.file(workspace, 'data.txt')
    await writeFile(filePath, body)
    const tid = await first.start(workspace, 'capture view', ['fs.read.workspace'])
    assert.equal((await first.wait(tid)).status, 'accepted')

    const reopened = await createRuntime({
        directory,
        persist: true,
        /** Verify resumed view reads line 320 while unchanged, then returns CONFLICT after unlink. */
        executor: async ({ task, results }) => {
            if (task.rounds === 1) {
                return call('view-read', { call_id: fileCallId, line: 320, max_lines: 1 })
            }
            if (task.rounds === 2) {
                assert.equal(results[0].result.content, lines[319] + '\n')
                await unlink(filePath)
                return call('view-read', { call_id: fileCallId, line: 1, max_lines: 1 })
            }
            assert.equal(results[0].code, 'CONFLICT')
            return done
        },
    })
    reopened.catalog.register(filesystem(reopened.storage))
    const client = await createApi(reopened, 'work')
    const resumed = await client.dispatch('session.resume', {
        tid,
        prompt: 'check persisted file view',
        abilities: ['fs.read.workspace'],
    })
    const outcome = await reopened.wait(resumed.tid)
    assert.equal(outcome.status, 'accepted', outcome.error)
})
