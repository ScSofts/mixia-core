import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { defaultDaemonToml } from 'mixia-daemon'
import { parseDaemonOptions } from '../packages/apps/mixia-daemon/dist/startup/arguments.js'
import { startMockDockerSocket, temporaryDirectory } from './fixture.mjs'

const entry = fileURLToPath(new URL('../packages/apps/mixia-daemon/bin.js', import.meta.url))
const execute = promisify(execFile)

test('daemon parser requires one command and leaves launch settings to configuration', () => {
    assert.deepEqual(parseDaemonOptions(['run', '-p', 'home', '--detach']), {
        command: 'run',
        path: 'home',
        detach: true,
    })
    const rejected = [[], ['init', 'run'], ['status', '--detach'], ['--init'], ['unknown']]
    rejected.forEach((args) => assert.throws(() => parseDaemonOptions(args)))
    const settings = ['host', 'port', 'allow-remote', 'workspace', 'core-entry']
    settings.forEach((name) => assert.throws(() => parseDaemonOptions(['run', '--' + name])))
})

test('detached CLI discovers a custom home, reloads settings on restart and releases both leases', async (t) => {
    const cwd = temporaryDirectory(t)
    const dockerSocket = await startMockDockerSocket(t)
    const home = join(cwd, 'custom home')
    const config = join(home, 'daemon', 'daemon.toml')

    /** Generate a valid daemon.toml configured to talk to the local mock Docker socket. */
    function configWithMockDocker(workspace) {
        return defaultDaemonToml({ port: 0, workspace })
            .replace(/transport\s*=\s*"auto"/, 'transport = "socket"')
            .replace(/docker_socket\s*=\s*"[^"]*"/, `docker_socket = ${JSON.stringify(dockerSocket)}`)
    }
    const env = {
        ...process.env,
        HOME: cwd,
        USERPROFILE: cwd,
        MIXIA_HOME: '',
        MIXIA_DAEMON_TOKEN: 'test'.repeat(10),
    }

    /** Run each command in a separate CLI process with isolated per-user discovery. */
    async function run(...args) {
        const { stdout } = await execute(process.execPath, [entry, ...args], {
            cwd,
            env,
            timeout: 20000,
            windowsHide: true,
        })
        return stdout ? JSON.parse(stdout) : undefined
    }

    assert.equal((await run('status')).running, false)
    await run('init', '--path', home)
    await writeFile(config, configWithMockDocker('first'))
    try {
        const started = await run('run', '--path', home, '--detach')
        const current = await run('status')
        assert.equal(current.state, 'ready')
        assert.equal(current.pid, started.pid)
        assert.equal(current.home, home)
        assert.equal((await globalThis.fetch(current.url + '/healthz')).status, 200)
        assert.equal(JSON.stringify(current).includes(env.MIXIA_DAEMON_TOKEN), false)
        await assert.rejects(run('run', '--path', home, '--detach'), /Another Mixia daemon/)
        await writeFile(config, 'invalid = true')
        await assert.rejects(run('restart'), /Invalid daemon configuration/)
        assert.equal((await run('status')).pid, current.pid)
        await writeFile(config, configWithMockDocker('second'))
        const restarted = await run('restart')
        assert.notEqual(restarted.pid, current.pid)
        assert.notEqual(restarted.core_pid, current.core_pid)
        await access(join(home, 'workspaces', 'second'))
        assert.equal((await run('stop')).running, false)
        assert.equal((await run('status')).state, 'stopped')
        await assert.rejects(readFile(join(home, 'daemon', '.daemon.pid')), { code: 'ENOENT' })
        await assert.rejects(readFile(join(home, '.cli.pid')), { code: 'ENOENT' })
        await assert.rejects(readFile(join(home, 'daemon', 'control.json')), { code: 'ENOENT' })
    } finally {
        await run('stop', '--path', home)
    }
})
