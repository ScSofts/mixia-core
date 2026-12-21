import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer as httpServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stringify } from 'smol-toml'
import { createServer } from 'mixia-cli'
import { loadConfiguration } from 'mixia-config'
import { createRuntime, uuid } from 'mixia-core'
import { initializeData } from 'mixia-daemon'
import { openAI, openAICompletions } from 'mixia-openai'
import { temporaryDirectory } from './fixture.mjs'

/** Build one minimal user message payload for direct provider adapter checks. */
function sampleMessage() {
    return [
        {
            id: uuid(),
            role: 'user',
            sender: { type: 'user' },
            created_at: Date.now(),
            content: [{ type: 'text', text: 'think briefly' }],
        },
    ]
}

test('reasoning_effort maps to wire reasoning fields on openai-responses and openai-completions', async () => {
    const seen = []
    const responses = openAI({
        endpoint: 'http://127.0.0.1/responses',
        /** Capture Responses API request body and return a minimal completed reply. */
        fetch: async (_url, init) => {
            seen.push(JSON.parse(init.body))
            return {
                ok: true,
                status: 200,
                /** Return a synthetic Responses API payload. */
                json: async () => ({
                    status: 'completed',
                    output: [{ type: 'message', content: [{ text: 'ok' }] }],
                }),
            }
        },
    })
    const completions = openAICompletions({
        endpoint: 'http://127.0.0.1/completions',
        /** Capture Chat Completions request body and return a minimal completed reply. */
        fetch: async (_url, init) => {
            seen.push(JSON.parse(init.body))
            return {
                ok: true,
                status: 200,
                /** Return a synthetic Chat Completions payload. */
                json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
            }
        },
    })
    const req = {
        model: 'demo-model',
        messages: sampleMessage(),
        tools: [],
        signal: new globalThis.AbortController().signal,
        generation: { reasoning_effort: 'high', temperature: 0.2 },
    }
    await responses(req)
    await completions(req)
    assert.deepEqual(seen[0].reasoning, { effort: 'high' })
    assert.equal(seen[0].reasoning_effort, undefined)
    assert.equal(seen[0].temperature, 0.2)
    assert.equal(seen[1].reasoning_effort, 'high')
    assert.equal(seen[1].reasoning, undefined)
    assert.equal(seen[1].temperature, 0.2)
})

test('multi-model config inherits provider defaults, validates windows and hides secrets', async (t) => {
    const path = temporaryDirectory(t)
    await initializeData(path)
    await writeFile(
        join(path, 'config.toml'),
        stringify({
            model: 'pro',
            provider: {
                adapter: 'openai-completions',
                endpoint: 'https://primary.example/v1/chat/completions',
                api_key: 'top-secret',
            },
            models: {
                pro: {
                    model: 'provider/pro-v1',
                    context_window: 131072,
                    reserve_tokens: 8192,
                    reasoning_effort: 'high',
                },
                fast: {
                    model: 'provider/fast-v1',
                    endpoint: 'https://secondary.example/v1/chat/completions',
                    api_key: 'secondary-secret',
                    context_window: 32768,
                    reasoning_effort: 'low',
                },
            },
        }),
    )
    const config = await loadConfiguration(path)
    assert.equal(config.models.pro.model, 'provider/pro-v1')
    assert.equal(config.models.pro.context_window, 131072)
    assert.equal(config.models.pro.reasoning_effort, 'high')
    assert.equal('api_key' in config.models.pro, false)
    assert.equal('endpoint' in config.models.fast, false)
    assert.equal(
        config.providerBundle.models.pro.provider.endpoint,
        'https://primary.example/v1/chat/completions',
    )
    assert.equal(config.providerBundle.models.pro.provider.api_key, 'top-secret')
    assert.equal(
        config.providerBundle.models.fast.provider.endpoint,
        'https://secondary.example/v1/chat/completions',
    )
    assert.equal(config.providerBundle.models.fast.provider.api_key, 'secondary-secret')

    await writeFile(
        join(path, 'config.toml'),
        stringify({
            model: 'broken',
            provider: { adapter: 'openai-completions' },
            models: { broken: { context_window: 4096, reserve_tokens: 4096 } },
        }),
    )
    await assert.rejects(loadConfiguration(path), { code: 'CONFIG' })
})

/** Build a Chat Completions tool-call reply invoking knowledge-read with verbose planning text. */
function knowledgeReadReply(body, text) {
    const readTool = body.tools.find((item) => item.function.description.startsWith('knowledge-read — '))
        .function.name
    return JSON.stringify({
        choices: [
            {
                message: {
                    content: text,
                    tool_calls: [{ function: { name: readTool, arguments: '{}' } }],
                },
            },
        ],
    })
}

test('live child-process model switch compacts before switching to a smaller context window', async (t) => {
    const path = temporaryDirectory(t)
    await initializeData(path)
    const requests = []
    let turn = 0
    let onThirdTurnReady
    const thirdTurnReached = new Promise((resolve) => {
        onThirdTurnReady = resolve
    })
    let releaseThirdTurn
    const thirdTurnGate = new Promise((resolve) => {
        releaseThirdTurn = resolve
    })

    const server = httpServer(async (req, res) => {
        let raw = ''
        for await (const chunk of req) {
            raw += chunk
        }
        const body = JSON.parse(raw)
        requests.push({ path: req.url, body })
        turn++
        if (turn <= 2) {
            return res.end(knowledgeReadReply(body, `Round ${turn} notes: ${'alpha '.repeat(600)}`))
        }
        if (turn === 3) {
            onThirdTurnReady()
            await thirdTurnGate
            return res.end(knowledgeReadReply(body, `Round 3 notes: ${'beta '.repeat(120)}`))
        }
        res.end(JSON.stringify({ choices: [{ message: { content: 'switched and finished cleanly' } }] }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())

    const base = `http://127.0.0.1:${server.address().port}`
    await writeFile(
        join(path, 'config.toml'),
        stringify({
            model: 'pro',
            provider: { adapter: 'openai-completions', endpoint: `${base}/pro` },
            models: {
                pro: {
                    model: 'wire-pro',
                    context_window: 24000,
                    reserve_tokens: 1024,
                    reasoning_effort: 'high',
                },
                compact: {
                    model: 'wire-compact',
                    endpoint: `${base}/compact`,
                    context_window: 6500,
                    reserve_tokens: 512,
                    reasoning_effort: 'low',
                },
                tiny: {
                    model: 'wire-tiny',
                    context_window: 500,
                    reasoning_effort: 'minimal',
                },
            },
        }),
    )

    const runtime = await createServer(await loadConfiguration(path))
    t.after(runtime.close)
    await runtime.storage.create('demo')
    const catalog = runtime.listModels()
    assert.equal(catalog.default_model, 'pro')
    assert.equal(catalog.models.length, 3)

    const tid = await runtime.start('demo', 'Investigate workspace and summarize')
    await thirdTurnReached

    await assert.rejects(runtime.switchModel({ tid, model: 'tiny' }), { code: 'LIMIT' })
    const switched = await runtime.switchModel({ tid, model: 'compact' })
    assert.equal(switched.tid, tid)
    assert.equal(switched.previous_model, 'pro')
    assert.equal(switched.model, 'compact')
    assert.equal(switched.reasoning_effort, 'low')
    assert.equal(switched.compacted, true)
    assert.ok(switched.compaction)
    assert.ok(switched.compaction.compressed_records > 0)
    assert.ok(switched.compaction.after_tokens < switched.compaction.before_tokens)

    const effortOnly = await runtime.switchModel({ tid, reasoning_effort: 'medium' })
    assert.equal(effortOnly.compacted, false)
    assert.equal(effortOnly.model, 'compact')
    assert.equal(effortOnly.reasoning_effort, 'medium')

    releaseThirdTurn()
    const done = await runtime.wait(tid)
    assert.equal(done.status, 'accepted')
    assert.equal(requests.length, 4)
    assert.equal(requests[0].path, '/pro')
    assert.equal(requests[0].body.model, 'wire-pro')
    assert.equal(requests[0].body.reasoning_effort, 'high')
    assert.equal(requests[3].path, '/compact')
    assert.equal(requests[3].body.model, 'wire-compact')
    assert.equal(requests[3].body.reasoning_effort, 'medium')
    await assert.rejects(runtime.switchModel({ tid, model: 'pro' }), { code: 'INVALID' })
})

test('switching runtime default model affects subsequent kernels and rejects unknown or impossible switches', async (t) => {
    const dir = temporaryDirectory(t)
    const calls = []
    const runtime = await createRuntime({
        directory: dir,
        model: 'large',
        modelProfiles: {
            large: { id: 'large', model: 'wire-large', context_window: 16000, reasoning_effort: 'high' },
            small: { id: 'small', model: 'wire-small', context_window: 8000, reasoning_effort: 'low' },
            tiny: { id: 'tiny', model: 'wire-tiny', context_window: 50, reasoning_effort: 'minimal' },
        },
        /** Record requested wire model and reasoning effort and finish immediately. */
        provider: async (request) => {
            calls.push({ model: request.model, effort: request.generation.reasoning_effort })
            return { content: 'ok' }
        },
    })
    t.after(runtime.close)
    await runtime.storage.create('demo')

    await assert.rejects(runtime.switchModel({ model: 'missing' }), { code: 'NOT_FOUND' })
    const def = await runtime.switchModel({ model: 'small', reasoning_effort: 'minimal' })
    assert.equal(def.previous_model, 'large')
    assert.equal(def.model, 'small')
    assert.equal(def.reasoning_effort, 'minimal')
    assert.equal(def.compacted, false)

    const tid1 = await runtime.start('demo', 'run with new default')
    await runtime.wait(tid1)
    assert.deepEqual(calls[0], { model: 'wire-small', effort: 'minimal' })

    const tid2 = await runtime.start('demo', 'run with explicit override', [], [], 0, [], {
        model: 'large',
        reasoning_effort: 'xhigh',
    })
    await runtime.wait(tid2)
    assert.deepEqual(calls[1], { model: 'wire-large', effort: 'xhigh' })
})
