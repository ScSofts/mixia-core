import assert from 'node:assert/strict'
import { test } from 'node:test'
import { link, lstat, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createStorage } from 'mixia-core'
import {
    buildContainerSpec,
    buildCreateArgs,
    buildExecCommand,
    collapseScopes,
    DEFAULT_UNPRIVILEGED_USER,
    defaultSandboxConfig,
    ensureWritableScopeOwnership,
    fingerprintContainer,
    hashHomeDirectory,
    parseNumericUser,
    requiredToolchainGrants,
    resolveContainerUser,
    sandboxConfigSchema,
    validateContainerCwd,
    validateLockScopes,
    validateWorkspaceScript,
} from 'mixia-sandbox'
import { temporaryDirectory } from './fixture.mjs'

test('validateLockScopes protects WORKSPACE.md, workspace-config.toml, root "." and kernel read-only policy', async (t) => {
    const dir = temporaryDirectory(t)
    const storage = await createStorage(dir)
    await storage.create('proj')
    const root = await storage.root('proj')
    await mkdir(join(root, 'src', 'sub'), { recursive: true })
    await mkdir(join(root, 'out'), { recursive: true })
    await writeFile(join(root, 'src', 'app.js'), 'console.log(1)\n')

    const kernelRo = await validateLockScopes(storage, 'proj', [], 'kernel')
    assert.deepEqual(kernelRo.scopes, [])

    await assert.rejects(
        () => validateLockScopes(storage, 'proj', ['src'], 'kernel'),
        (error) => error.code === 'DENIED',
    )
    await assert.rejects(
        () => validateLockScopes(storage, 'proj', ['.'], 'worker'),
        (error) => error.code === 'PATH',
    )
    await assert.rejects(
        () => validateLockScopes(storage, 'proj', ['WORKSPACE.md'], 'worker'),
        (error) => error.code === 'DENIED',
    )
    await assert.rejects(
        () => validateLockScopes(storage, 'proj', ['workspace-config.toml'], 'worker'),
        (error) => error.code === 'DENIED',
    )
    await assert.rejects(
        () => validateLockScopes(storage, 'proj', ['../global'], 'worker'),
        (error) => error.code === 'PATH',
    )
    await assert.rejects(
        () => validateLockScopes(storage, 'proj', ['src/app.js'], 'worker'),
        (error) => error.code === 'PATH',
    )
    await assert.rejects(
        () => validateLockScopes(storage, 'global', [], 'worker'),
        (error) => error.code === 'DENIED',
    )

    const workerRw = await validateLockScopes(storage, 'proj', ['out', 'src/sub', 'src'], 'worker')
    assert.deepEqual(
        workerRw.scopes.map((item) => item.scope),
        ['out', 'src'],
    )
    assert.equal(await validateContainerCwd(root, 'src/sub'), '/workspace/src/sub')
    assert.equal(await validateWorkspaceScript(root, 'src/app.js'), '/workspace/src/app.js')
    await assert.rejects(
        () => validateWorkspaceScript(root, 'WORKSPACE.md'),
        (error) => error.code === 'DENIED',
    )

    try {
        await symlink(join(root, 'out'), join(root, 'link-dir'), 'junction')
        await assert.rejects(
            () => validateLockScopes(storage, 'proj', ['link-dir'], 'worker'),
            (error) => error.code === 'PATH',
        )
    } catch {
        // Symlink/junction creation can be restricted on unprivileged Windows hosts.
    }
})

test('fingerprintContainer separates incompatible assignments, toolchains, policies and epochs', () => {
    const config = defaultSandboxConfig()
    const base = buildContainerSpec({
        owner: { kind: 'worker', slot: 0 },
        assignment: 'assign-1',
        workspaceId: 'proj',
        workspaceRoot: '/tmp/proj',
        workspaceEpoch: 0,
        toolchain: 'bash',
        policy: config.toolchains.bash,
        user: config.user,
        network: 'none',
        scopes: [],
    })
    const fpBase = fingerprintContainer(base)
    assert.equal(fpBase, fingerprintContainer({ ...base }))
    assert.notEqual(fpBase, fingerprintContainer({ ...base, assignment: 'assign-2' }))
    assert.notEqual(
        fpBase,
        fingerprintContainer({ ...base, toolchain: 'python', image: config.toolchains.python.image }),
    )
    assert.notEqual(fpBase, fingerprintContainer({ ...base, network: 'bridge' }))
    assert.notEqual(fpBase, fingerprintContainer({ ...base, memoryMb: 1024 }))
    assert.notEqual(fpBase, fingerprintContainer({ ...base, workspaceEpoch: 1 }))
    assert.notEqual(
        fpBase,
        fingerprintContainer({
            ...base,
            scopes: [{ scope: 'src', hostPath: '/tmp/proj/src', containerPath: '/workspace/src' }],
        }),
    )
})

test('buildCreateArgs and buildExecCommand enforce hardened Docker flags and independent toolchains', () => {
    const config = sandboxConfigSchema.parse({
        toolchains: {
            python: { memory_mb: 768, cpus: 2, pids_limit: 96, allow_network: true },
            node: { memory_mb: 256, tmpfs_mb: 32 },
        },
    })
    const spec = buildContainerSpec({
        owner: { kind: 'worker', slot: 1 },
        assignment: 'assign-1',
        workspaceId: 'proj',
        workspaceRoot: '/data/workspaces/proj',
        globalRoot: '/data/workspaces/global',
        workspaceEpoch: 0,
        toolchain: 'python',
        policy: config.toolchains.python,
        user: config.user,
        network: 'none',
        scopes: collapseScopes([
            { scope: 'src', hostPath: '/data/workspaces/proj/src', containerPath: '/workspace/src' },
        ]),
    })
    const args = buildCreateArgs(spec, hashHomeDirectory('/data'), 'inst-1')
    assert(args.includes('--init'))
    assert(args.includes('--read-only'))
    assert(args.includes('--cap-drop=ALL'))
    assert(args.includes('--security-opt=no-new-privileges:true'))
    assert(args.includes('--network'))
    assert.equal(args[args.indexOf('--network') + 1], 'none')
    assert.equal(args[args.indexOf('--memory') + 1], '768m')
    assert.equal(args[args.indexOf('--memory-swap') + 1], '768m')
    assert.equal(args[args.indexOf('--pids-limit') + 1], '96')
    assert(args.includes('type=bind,source=/data/workspaces/proj,target=/workspace,readonly'))
    assert(args.includes('type=bind,source=/data/workspaces/global,target=/global,readonly'))
    assert(args.includes('type=bind,source=/data/workspaces/proj/src,target=/workspace/src'))

    assert.deepEqual(buildExecCommand({ toolchain: 'bash', command: 'echo hi' }), {
        argv: ['bash', '-s'],
        stdin: 'echo hi\n',
    })
    assert.deepEqual(buildExecCommand({ toolchain: 'python', code: 'print(1)', args: ['a'] }), {
        argv: ['python3', '-', 'a'],
        stdin: 'print(1)',
    })
    assert.deepEqual(buildExecCommand({ toolchain: 'node', file: '/workspace/app.js', args: ['--x'] }), {
        argv: ['node', '/workspace/app.js', '--x'],
        stdin: '',
    })
    assert.deepEqual(requiredToolchainGrants('bash', [], false), ['sandbox.exec.bash'])
    assert.deepEqual(requiredToolchainGrants('python', ['src'], false), [
        'sandbox.exec.python',
        'sandbox.write.python',
    ])
    assert.deepEqual(requiredToolchainGrants('node', ['src'], true), [
        'sandbox.exec.node',
        'sandbox.write.node',
        'sandbox.network.node',
    ])
})

test('buildCreateArgs quotes full key=value CSV fields for mount paths with commas or quotes', () => {
    const config = defaultSandboxConfig()
    const spec = buildContainerSpec({
        owner: { kind: 'worker', slot: 0 },
        assignment: 'assign-csv',
        workspaceId: 'proj',
        workspaceRoot: '/data/team,one/proj',
        workspaceEpoch: 0,
        toolchain: 'bash',
        policy: config.toolchains.bash,
        user: config.user,
        network: 'none',
        scopes: [
            {
                scope: 'dir with spaces',
                hostPath: '/data/team,one/proj/dir with spaces',
                containerPath: '/workspace/dir with spaces',
            },
            {
                scope: 'dir,with,comma',
                hostPath: '/data/team,one/proj/dir,with,comma',
                containerPath: '/workspace/dir,with,comma',
            },
            {
                scope: 'dir"quote',
                hostPath: '/data/team,one/proj/dir"quote',
                containerPath: '/workspace/dir"quote',
            },
        ],
    })
    const args = buildCreateArgs(spec, hashHomeDirectory('/data'), 'inst-csv')
    assert(args.includes('type=bind,"source=/data/team,one/proj",target=/workspace,readonly'))
    assert(
        args.includes(
            'type=bind,"source=/data/team,one/proj/dir with spaces",target=/workspace/dir with spaces',
        ),
    )
    assert(
        args.includes(
            'type=bind,"source=/data/team,one/proj/dir,with,comma","target=/workspace/dir,with,comma"',
        ),
    )
    assert(args.includes('type=bind,"source=/data/team,one/proj/dir""quote","target=/workspace/dir""quote"'))
})

/** Create a stub HostIdentity reporting a fixed Linux uid and gid. */
function linuxHost(uid, gid) {
    return {
        platform: 'linux',
        /** Return the mocked POSIX user ID. */
        getuid: () => uid,
        /** Return the mocked POSIX group ID. */
        getgid: () => gid,
    }
}

test('resolveContainerUser aligns non-root POSIX hosts and never runs containers as root', () => {
    assert.equal(defaultSandboxConfig().user, 'auto')
    assert.equal(resolveContainerUser('auto', linuxHost(1000, 1000)), '1000:1000')
    assert.equal(resolveContainerUser('auto', linuxHost(0, 0)), DEFAULT_UNPRIVILEGED_USER)
    assert.equal(resolveContainerUser('auto', { platform: 'win32' }), DEFAULT_UNPRIVILEGED_USER)
    assert.equal(resolveContainerUser('65532:65532', linuxHost(1000, 1000)), '65532:65532')
    assert.deepEqual(parseNumericUser('65532:65532'), { uid: 65532, gid: 65532 })
    assert.equal(parseNumericUser('0:0'), undefined)
    assert.equal(parseNumericUser('nobody:nogroup'), undefined)
})

test('ensureWritableScopeOwnership rejects hard-linked files before modifying any ownership', async (t) => {
    const dir = temporaryDirectory(t)
    const outside = join(dir, 'outside.txt')
    const scopeDir = join(dir, 'work')
    const regular = join(scopeDir, 'a-regular.txt')
    const hardlink = join(scopeDir, 'z-linked.txt')
    await mkdir(scopeDir, { recursive: true })
    await writeFile(outside, 'secret outside scope\n')
    await writeFile(regular, 'normal file inside scope\n')
    await link(outside, hardlink)

    const outsideBefore = await lstat(outside)
    const regularBefore = await lstat(regular)
    const scopeBefore = await lstat(scopeDir)

    await assert.rejects(
        () =>
            ensureWritableScopeOwnership(
                [{ scope: 'work', hostPath: scopeDir, containerPath: '/workspace/work' }],
                DEFAULT_UNPRIVILEGED_USER,
            ),
        (error) => error.code === 'DENIED',
    )

    const outsideAfter = await lstat(outside)
    const regularAfter = await lstat(regular)
    const scopeAfter = await lstat(scopeDir)
    assert.equal(outsideAfter.uid, outsideBefore.uid)
    assert.equal(outsideAfter.gid, outsideBefore.gid)
    assert.equal(regularAfter.uid, regularBefore.uid)
    assert.equal(regularAfter.gid, regularBefore.gid)
    assert.equal(scopeAfter.uid, scopeBefore.uid)
    assert.equal(scopeAfter.gid, scopeBefore.gid)
})
