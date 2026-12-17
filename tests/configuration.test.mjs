import assert from 'node:assert/strict'
import { test } from 'node:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { initializeData, loadConfiguration } from 'mixia-config'
import { temporaryDirectory } from './fixture.mjs'

test('initialization preserves worker overrides and rejects invalid settings', (t) => {
    const path = temporaryDirectory(t)
    assert.throws(() => loadConfiguration(path, {}), /mixia --init --path/)
    initializeData(path)
    const worker = join(path, 'workers', 'common', 'config.toml')
    writeFileSync(worker, 'name = "custom"\nmodel = "local"\n')
    initializeData(path)
    const { workers } = loadConfiguration(path, {})
    assert.deepEqual(
        workers.map((w) => w.id),
        ['common', 'config-global'],
    )
    assert.equal(workers[0].name, 'custom')
    assert.equal(workers[0].model, 'local')
    writeFileSync(worker, 'model = false')
    assert.throws(() => loadConfiguration(path, {}), { code: 'CONFIG' })
})
