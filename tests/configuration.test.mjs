import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { createServer } from '../packages/apps/mixia-cli/dist/startup/server.js'
import { loadConfiguration } from 'mixia-config'
import { initializeData } from 'mixia-daemon'
import { temporaryDirectory } from './fixture.mjs'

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
