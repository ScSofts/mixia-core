import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSystemPrompt, createRuntime } from 'mixia-core'
import { createApi } from '../packages/apps/mixia-cli/dist/api/index.js'
import { filesystem } from 'mixia-fs'
import { temporaryDirectory } from './fixture.mjs'

test('buildSystemPrompt tailors structure, global connection, package rule and tools by role', () => {
    const kernelPrompt = buildSystemPrompt({
        role: 'kernel',
        tid: 'k-1',
        workspace_id: 'demo',
        presetName: 'kernel',
        tools: ['spawn', 'wait', 'knowledge-update', 'todo-add', 'call'],
        abilityTools: [{ name: 'sandbox.bash', description: 'bash', parameters: {} }],
    })
    const workerPrompt = buildSystemPrompt({
        role: 'worker',
        tid: 'w-1',
        parent_tid: 'k-1',
        workspace_id: 'demo',
        presetName: 'common',
        tools: ['call', 'submit', 'knowledge-read'],
        abilityTools: [
            { name: 'fs.read', description: 'read', parameters: {} },
            { name: 'sandbox.python', description: 'python', parameters: {} },
        ],
    })

    assert.match(kernelPrompt, /Role: Kernel/)
    assert.match(kernelPrompt, /knowledge-update/)
    assert.match(kernelPrompt, /todo-list/)
    assert.match(kernelPrompt, /Kernel sandboxes are strictly read-only/)
    assert.match(kernelPrompt, /Global workspace \(`global`\): Connected to every workspace by default/)
    assert.match(kernelPrompt, /\/global/)
    assert.match(kernelPrompt, /NEVER in the container filesystem/)
    assert.doesNotMatch(kernelPrompt, /call `submit`/)

    assert.match(workerPrompt, /Role: Worker/)
    assert.match(workerPrompt, /parent_tid: k-1/)
    assert.match(workerPrompt, /WORKSPACE\.md` is read-only/)
    assert.match(workerPrompt, /submit/)
    assert.match(workerPrompt, /lock_scopes/)
    assert.match(workerPrompt, /Global workspace \(`global`\): Connected to every workspace by default/)
    assert.match(workerPrompt, /NEVER in the container filesystem/)
    assert.doesNotMatch(workerPrompt, /todo-list/)
    assert.match(workerPrompt, /Filesystem \(`fs\.\*`\)/)
    assert.match(workerPrompt, /Sandboxes \(`sandbox\.\*`\)/)
})

test('runtime separates SOUL persona from system prompt and connects global read abilities by default', async (t) => {
    const dir = temporaryDirectory(t)
    const seen = []
    let spawnedTid
    const runtime = await createRuntime({
        directory: dir,
        model: 'test-model',
        kernel: { instructions: 'Custom SOUL style: speak like a haiku poet.' },
        /** Capture assembled system messages for kernel and worker turns. */
        provider: async (request) => {
            const systemTexts = request.messages
                .filter((msg) => msg.role === 'system')
                .map((msg) => msg.content.map((block) => ('text' in block ? block.text : '')).join(''))
            seen.push({ model: request.model, systemTexts })
            const isWorker = systemTexts[0].includes('Role: Worker')
            if (isWorker) {
                return {
                    deliverable: {
                        summary: 'checked',
                        artifacts: [],
                        verification: [],
                        remaining_issues: [],
                    },
                }
            }
            if (seen.length === 1) {
                return {
                    calls: [
                        {
                            name: 'spawn',
                            args: {
                                preset: 'common',
                                prompt: 'check global',
                                abilities: ['fs.read.global'],
                            },
                        },
                    ],
                }
            }
            if (!spawnedTid) {
                const tasks = runtime.tree()
                spawnedTid = tasks.find((task) => task.parent_tid)?.tid
                return { calls: [{ name: 'wait', args: { tids: [spawnedTid], mode: 'all' } }] }
            }
            return { accept: [spawnedTid], content: 'done' }
        },
    })
    t.after(runtime.close)
    runtime.catalog.register(filesystem(runtime.storage))

    const api = await createApi(runtime, 'demo')
    const { tid } = await api.dispatch('kernel.start', { prompt: 'inspect' })
    const tasks = runtime.tree(tid)
    const kernelMeta = tasks.find((task) => task.tid === tid)
    assert.ok(kernelMeta.abilities.includes('fs.read.global'))
    assert.ok(kernelMeta.abilities.includes('fs.list.global'))
    assert.ok(kernelMeta.abilities.includes('fs.stat.global'))

    const outcome = await runtime.wait(tid)
    assert.equal(outcome.status, 'accepted')
    const kernelHeaders = seen.find((entry) => entry.systemTexts[0].includes('Role: Kernel')).systemTexts
    const workerHeaders = seen.find((entry) => entry.systemTexts[0].includes('Role: Worker')).systemTexts
    assert.match(kernelHeaders[0], /^# Agent Structure/)
    assert.doesNotMatch(kernelHeaders[0], /haiku poet/)
    assert.equal(kernelHeaders[1], 'Custom SOUL style: speak like a haiku poet.')
    assert.ok(kernelHeaders.some((text) => text.includes('"todos":')))
    assert.match(workerHeaders[0], /^# Agent Structure/)
    assert.doesNotMatch(workerHeaders[0], /haiku poet/)
    assert.equal(
        workerHeaders.some((text) => text.includes('"todos":')),
        false,
    )
})
