import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { initializeData, loadConfiguration } from 'mixia-config'
import { temporaryDirectory } from './fixture.mjs'

test('initialization preserves worker overrides and rejects invalid settings', async (t) => {
    const path = temporaryDirectory(t)
    await assert.rejects(() => loadConfiguration(path, {}), /mixia --init --path/)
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
