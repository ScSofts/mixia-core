import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer as httpServer } from 'node:http'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createProviderModel, createServer, providerAdapters } from 'mixia-cli'
import { openAICompletions } from 'mixia-openai'
import { parse, stringify } from 'smol-toml'
import { globalSettings, hostDefaults, loadConfiguration, PROVIDER_ADAPTERS } from 'mixia-config'
import {
    AGENT_TRANSPORT_ENV_KEYS,
    completed,
    contextDefaults,
    defaults,
    presets,
    retrievalDefaults,
    taskStatusSchema,
    TERMINAL_TASK_STATUSES,
    uuid,
    viewDefaults,
} from 'mixia-core'
import {
    ALLOWED_TRANSPORT_KEYS,
    daemonTomlSchema,
    defaultDaemonToml,
    initializeData,
    initializeHome,
    loadDaemonConfig,
} from 'mixia-daemon'
import { temporaryDirectory } from './fixture.mjs'

test('fresh home settings match runtime defaults and workers inherit the selected model', async (t) => {
    const path = temporaryDirectory(t)
    const home = await initializeHome(path)
    const config = await loadConfiguration(path)
    const file = parse(await readFile(config.paths.config, 'utf8'))
    assert.equal(file.provider.adapter, hostDefaults.provider.adapter)
    assert.deepEqual(config.provider, hostDefaults.provider)
    assert.equal((await readdir(home.daemonDir)).includes('secrets.env'), false)
    assert.equal(config.model, hostDefaults.model)
    assert.equal(config.workspace, hostDefaults.workspace)
    assert.equal(config.persist, hostDefaults.persist)
    assert.deepEqual({ tokens: Infinity, cost: Infinity, ...config.limits }, defaults)
    assert.deepEqual(config.context, {
        compression: contextDefaults,
        retrieval: retrievalDefaults,
        view: viewDefaults,
    })
    await writeFile(config.paths.config, stringify({ ...file, model: 'selected' }))
    const { workers } = await loadConfiguration(path)
    assert.deepEqual(workers.map(publicSettings), presets('selected').map(publicSettings))
    const generated = parse(await readFile(home.daemonConfig, 'utf8'))
    assert.deepEqual(globalThis.structuredClone(generated), daemonTomlSchema.parse({}))

    /** Compare the fields stored in TOML and the model inherited at startup. */
    function publicSettings({ id, name, model, description, skills, supported_abilities }) {
        return { id, name, model, description, skills, supported_abilities }
    }
})

test('daemon initialization validates before writing, escapes TOML and preserves existing settings', async (t) => {
    const path = temporaryDirectory(t)
    await assert.rejects(initializeHome(path, { host: '0.0.0.0' }), { code: 'CONFIG' })
    assert.deepEqual(await readdir(path), [])
    const host = 'example"\\host'
    assert.equal(parse(defaultDaemonToml({ host, allowRemote: true })).network.host, host)
    const home = await initializeHome(path, { port: 0, workspace: 'demo' })
    await writeFile(join(path, 'config.toml'), 'model = "custom"\n')
    await initializeHome(path)
    const saved = await loadDaemonConfig(home.root)
    assert.equal(saved.network.port, 0)
    assert.equal(saved.supervisor.workspace, 'demo')
    assert.equal((await loadConfiguration(path)).model, 'custom')
    assert.throws(() => defaultDaemonToml({ workspace: 'global' }), { code: 'CONFIG' })
    assert.throws(() => defaultDaemonToml({ workspace: 'a'.repeat(65) }), { code: 'CONFIG' })
})

test('shared adapter, terminal-status and transport-env definitions stay synchronized across packages', () => {
    assert.deepEqual(Object.keys(providerAdapters).sort(), [...PROVIDER_ADAPTERS].sort())
    PROVIDER_ADAPTERS.forEach((adapter) => {
        const model = createProviderModel({ adapter, api_key: 'test-key' })
        assert.equal(typeof model, 'function')
    })
    assert.throws(() => createProviderModel({ adapter: 'nonexistent' }), { code: 'CONFIG' })
    const terminal = new Set(TERMINAL_TASK_STATUSES)
    taskStatusSchema.options.forEach((status) => {
        assert.equal(completed(status), terminal.has(status))
    })
    AGENT_TRANSPORT_ENV_KEYS.forEach((key) => {
        assert.ok(ALLOWED_TRANSPORT_KEYS.includes(key))
    })
})

test('provider requires an explicit adapter, valid endpoint, nonempty key and paired prices when supplied', async (t) => {
    const path = temporaryDirectory(t)
    await initializeData(path)
    const adapter = hostDefaults.provider.adapter
    for (const provider of [
        { endpoint: 'https://example.org' },
        { adapter: 'unknown' },
        { adapter, api_key: ' ' },
        { adapter, endpoint: 'file:///tmp' },
        { adapter, prices: { input: 1 } },
    ]) {
        await writeFile(join(path, 'config.toml'), stringify({ provider }))
        await assert.rejects(loadConfiguration(path), { code: 'CONFIG' })
    }
})

test('global agent edits preserve the private provider without exposing it', async (t) => {
    const path = temporaryDirectory(t)
    await initializeData(path)
    const provider = { ...hostDefaults.provider, api_key: 'private-key' }
    await writeFile(join(path, 'config.toml'), stringify({ provider }))
    const [read, update] = globalSettings(await loadConfiguration(path)).tools
    const { revision, ...settings } = await read.execute()
    assert.deepEqual(settings, { model: undefined, skills: [], generation: {} })
    await update.execute({ revision, model: 'selected' }, { signal: globalThis.AbortSignal.timeout(5000) })
    assert.deepEqual((await loadConfiguration(path)).provider, provider)
})

for (const adapter of ['openai-responses', 'openai-completions']) {
    test(`agent uses the configured ${adapter} protocol independently of endpoint and environment`, async (t) => {
        const path = temporaryDirectory(t)
        await initializeData(path)
        const chat = adapter === 'openai-completions'
        const requests = []
        const server = httpServer(async (req, res) => {
            let body = ''
            for await (const chunk of req) {
                body += chunk
            }
            requests.push({ body: JSON.parse(body), auth: req.headers.authorization })
            const reply = chat
                ? { choices: [{ message: { content: 'done' } }] }
                : { status: 'completed', output: [{ type: 'message', content: [{ text: 'done' }] }] }
            res.end(JSON.stringify(reply))
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        t.after(() => server.close())
        const endpoint = `http://127.0.0.1:${server.address().port}/model`
        const provider = { adapter, endpoint, ...(chat ? {} : { api_key: 'toml-key' }) }
        await writeFile(join(path, 'config.toml'), stringify({ model: 'selected', provider }))
        const original = process.env
        t.after(() => {
            process.env = original
        })
        process.env = {
            ...original,
            MIXIA_MODEL: 'ignored',
            MIXIA_CHAT_ENDPOINT: 'invalid',
            MIXIA_INPUT_PRICE: 'invalid',
            MIXIA_CHAT_KEY: 'ignored',
            OPENAI_API_KEY: 'ignored',
        }
        const runtime = await createServer(await loadConfiguration(path))
        t.after(runtime.close)
        await runtime.storage.create('demo')
        const result = await runtime.wait(await runtime.start('demo', 'hello'))
        assert.equal(result.status, 'accepted')
        assert.equal(requests.length, 1)
        const [{ body, auth }] = requests
        assert.equal(body.model, 'selected')
        assert.equal(auth, chat ? undefined : 'Bearer toml-key')
        assert.equal(Array.isArray(body.messages), chat)
        assert.equal(Array.isArray(body.input), !chat)
    })
}

test('initialization preserves worker overrides and rejects invalid settings', async (t) => {
    const path = temporaryDirectory(t)
    await assert.rejects(() => loadConfiguration(path), /mixia-daemon init --path/)
    await initializeData(path)
    const worker = join(path, 'workers', 'common', 'config.toml')
    await writeFile(worker, 'name = "custom"\nmodel = "local"\n')
    await initializeData(path)
    const { workers } = await loadConfiguration(path)
    assert.deepEqual(
        workers.map((w) => w.id),
        ['common', 'config-global'],
    )
    assert.equal(workers[0].name, 'custom')
    assert.equal(workers[0].model, 'local')
    await writeFile(worker, 'model = false')
    await assert.rejects(() => loadConfiguration(path), { code: 'CONFIG' })
})

test('openai-completions adapter decodes multiple tool_calls returned in one model turn', async () => {
    const model = openAICompletions({
        endpoint: 'http://127.0.0.1/mock',
        /** Return two tool calls in one Chat Completions message to verify multi-call merging. */
        fetch: async (_url, init) => {
            const payload = JSON.parse(init.body)
            /** Resolve the encoded wire tool name for one logical syscall name. */
            const wire = (name) =>
                payload.tools.find((item) => item.function.description.startsWith(`${name} — `)).function.name
            return {
                ok: true,
                status: 200,
                /** Return a synthetic Chat Completions JSON envelope with two tool_calls. */
                json: async () => ({
                    choices: [
                        {
                            message: {
                                content: null,
                                tool_calls: [
                                    { function: { name: wire('review'), arguments: '{"accept":["w-1"]}' } },
                                    { function: { name: wire('knowledge-read'), arguments: '{}' } },
                                ],
                            },
                        },
                    ],
                }),
            }
        },
    })
    const reply = await model({
        model: 'test-model',
        messages: [
            {
                id: uuid(),
                role: 'user',
                sender: { type: 'user' },
                created_at: Date.now(),
                content: [{ type: 'text', text: 'finish' }],
            },
        ],
        tools: [
            { name: 'review', description: 'accept children', parameters: {} },
            { name: 'knowledge-read', description: 'read workspace doc', parameters: {} },
        ],
        signal: new globalThis.AbortController().signal,
        generation: {},
    })
    assert.deepEqual(reply.accept, ['w-1'])
    assert.deepEqual(reply.calls, [{ name: 'knowledge-read', args: {} }])
})
