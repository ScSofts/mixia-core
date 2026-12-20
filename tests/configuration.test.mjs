import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createServer } from '../packages/apps/mixia-cli/dist/startup/server.js'
import { parse } from 'smol-toml'
import { hostDefaults, loadConfiguration } from 'mixia-config'
import { contextDefaults, defaults, presets, retrievalDefaults, viewDefaults } from 'mixia-core'
import {
    ALLOWED_SECRET_KEYS,
    daemonTomlSchema,
    defaultDaemonToml,
    initializeData,
    initializeHome,
    loadDaemonConfig,
    parseSecretsEnv,
} from 'mixia-daemon'
import { temporaryDirectory } from './fixture.mjs'

test('fresh home settings match runtime defaults and workers inherit the selected model', async (t) => {
    const path = temporaryDirectory(t)
    const home = await initializeHome(path)
    const config = await loadConfiguration(path, {})
    assert.equal(config.model, hostDefaults.model)
    assert.equal(config.workspace, hostDefaults.workspace)
    assert.equal(config.persist, hostDefaults.persist)
    assert.deepEqual({ tokens: Infinity, cost: Infinity, ...config.limits }, defaults)
    assert.deepEqual(config.context, {
        compression: contextDefaults,
        retrieval: retrievalDefaults,
        view: viewDefaults,
    })
    const { workers } = await loadConfiguration(path, { MIXIA_MODEL: 'selected' })
    assert.deepEqual(workers.map(publicSettings), presets('selected').map(publicSettings))
    const generated = parse(await readFile(home.daemonConfig, 'utf8'))
    assert.deepEqual(globalThis.structuredClone(generated), daemonTomlSchema.parse({}))
    const secrets = await readFile(home.secretsFile, 'utf8')
    assert.deepEqual(parseSecretsEnv(secrets), {})
    ALLOWED_SECRET_KEYS.forEach((key) => assert.ok(secrets.includes('# ' + key + '=')))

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
    assert.equal((await loadConfiguration(path, {})).model, 'custom')
})

test('server rejects an empty selected OpenAI key before starting any task', async (t) => {
    const path = temporaryDirectory(t)
    await initializeData(path)
    const config = await loadConfiguration(path, {})
    const previous = process.env.OPENAI_API_KEY
    t.after(() => {
        if (previous === undefined) {
            delete process.env.OPENAI_API_KEY
            return
        }
        process.env.OPENAI_API_KEY = previous
    })
    process.env.OPENAI_API_KEY = ''
    await assert.rejects(createServer(config), { code: 'CONFIG' })
    const runtime = await createServer({ ...config, endpoint: 'https://example.org/chat' })
    await runtime.close()
})

test('initialization preserves worker overrides and rejects invalid settings', async (t) => {
    const path = temporaryDirectory(t)
    await assert.rejects(() => loadConfiguration(path, {}), /mixia-daemon --init --path/)
    await initializeData(path)
    const worker = join(path, 'workers', 'common', 'config.toml')
    await writeFile(worker, 'name = "custom"\nmodel = "local"\n')
    await initializeData(path)
    const { workers } = await loadConfiguration(path, {})
    assert.deepEqual(
        workers.map((w) => w.id),
        ['common', 'config-global'],
    )
    assert.equal(workers[0].name, 'custom')
    assert.equal(workers[0].model, 'local')
    await writeFile(worker, 'model = false')
    await assert.rejects(() => loadConfiguration(path, {}), { code: 'CONFIG' })
})
