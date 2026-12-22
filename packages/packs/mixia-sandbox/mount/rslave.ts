import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, rmdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { runtimeError } from 'mixia-core'
import type { SandboxConfig } from '../config/schema.js'
import type { ResolvedScope } from '../policy/scopes.js'
import {
    mapHostPath,
    stageDirForOwner,
    stageRootDir,
    type MountController,
    type PreparedStage,
} from './controller.js'

const UMOUNT_RETRIES = 3
const UMOUNT_RETRY_DELAY_MS = 15

/** Minimal environment passed to Linux mount/umount binaries. */
function mountEnv(): NodeJS.ProcessEnv {
    return process.env.PATH ? { PATH: process.env.PATH } : {}
}

/** Pause briefly between umount retries to absorb containerd-shim exec cwd reaping. */
function delay(ms: number): Promise<void> {
    return new Promise((done) => {
        const timer = setTimeout(done, ms)
        timer.unref()
    })
}

/** Detect Linux mount/umount errors indicating an active open FD or cwd still pins the mount. */
export function isBusyMountError(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error)
    return /busy|ebusy/i.test(text)
}

/** Detect umount errors indicating the target path is already unmounted or absent. */
function isNotMountedError(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error)
    return /not mounted|no such file|invalid argument/i.test(text)
}

/** Run a short-lived Linux mount or umount command with shell disabled. */
function runMountCommand(bin: 'mount' | 'umount', args: readonly string[], timeoutMs: number): Promise<void> {
    return new Promise<void>((resolvePromise, reject) => {
        execFile(
            bin,
            [...args],
            {
                shell: false,
                encoding: 'utf8',
                timeout: timeoutMs,
                maxBuffer: 1024 * 1024,
                env: mountEnv(),
            },
            (error, _stdout, stderr) => {
                if (error) {
                    const detail = stderr?.trim() || error.message
                    reject(runtimeError('SANDBOX_MOUNT', detail))
                    return
                }
                resolvePromise()
            },
        )
    })
}

/** Decode octal escape sequences used by Linux /proc/self/mountinfo (e.g. \040 for space). */
function unescapeMountInfoPath(raw: string): string {
    return raw.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)))
}

/** List all active Linux mount points located at or underneath prefix, sorted deepest first. */
export async function listActiveMountsUnder(prefix: string): Promise<string[]> {
    let raw: string
    try {
        raw = await readFile('/proc/self/mountinfo', 'utf8')
    } catch {
        return []
    }
    const normalized = resolve(prefix)
    const matches = raw
        .split('\n')
        .map((line) => line.split(' ')[4])
        .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
        .map(unescapeMountInfoPath)
        .filter((mountPoint) => mountPoint === normalized || mountPoint.startsWith(normalized + '/'))
    return [...new Set(matches)].sort((a, b) => b.length - a.length)
}

/** Unmount one mount point with a brief retry loop for post-exec cwd reaping before surfacing EBUSY. */
async function unmountWithRetry(target: string, timeoutMs: number): Promise<void> {
    for (let attempt = 0; attempt <= UMOUNT_RETRIES; attempt++) {
        try {
            await runMountCommand('umount', [target], timeoutMs)
            return
        } catch (error) {
            if (isNotMountedError(error)) {
                return
            }
            if (!isBusyMountError(error) || attempt === UMOUNT_RETRIES) {
                throw error
            }
            await delay(UMOUNT_RETRY_DELAY_MS)
        }
    }
}

/** Unmount every path in targets sequentially, deepest paths first. */
async function unmountAll(targets: readonly string[], timeoutMs: number): Promise<void> {
    const ordered = [...new Set(targets)].sort((a, b) => b.length - a.length)
    for (const target of ordered) {
        await unmountWithRetry(target, timeoutMs)
    }
}

/** Remove an empty unmounted staging directory without ever touching workspace contents. */
async function removeEmptyDir(path: string): Promise<void> {
    try {
        await rmdir(path)
    } catch {
        // Ignore ENOENT or non-empty dirs to guarantee workspace files are never deleted.
    }
}

/** Options required to construct a Linux host rslave bind-mount controller. */
export interface LinuxRslaveMountOptions {
    readonly dataDir: string
    readonly hostDataDir?: string
    readonly timeoutMs: number
}

/** Create a Linux host mount controller managing shared read-only staging dirs and live scope mounts. */
export function createLinuxRslaveMountController(options: LinuxRslaveMountOptions): MountController {
    const timeoutMs = options.timeoutMs

    /** Create and bind-mount a per-owner shared read-only workspace stage on the Linux host. */
    async function prepareStage(ownerKey: string, workspaceRoot: string): Promise<PreparedStage> {
        const hostStagePath = stageDirForOwner(options.dataDir, ownerKey)
        const stale = await listActiveMountsUnder(hostStagePath)
        await unmountAll(stale, timeoutMs)
        await mkdir(hostStagePath, { recursive: true })
        await runMountCommand('mount', ['--bind', workspaceRoot, hostStagePath], timeoutMs)
        try {
            await runMountCommand('mount', ['-o', 'remount,bind,ro', hostStagePath], timeoutMs)
            await runMountCommand('mount', ['--make-shared', hostStagePath], timeoutMs)
        } catch (error) {
            await unmountWithRetry(hostStagePath, timeoutMs).catch(() => undefined)
            await removeEmptyDir(hostStagePath)
            throw error
        }
        return {
            hostStagePath,
            mountSourcePath: mapHostPath(hostStagePath, options.dataDir, options.hostDataDir),
            propagation: 'rslave',
        }
    }

    /** Reconcile writable submounts in place, rolling back added mounts on partial failure. */
    async function syncScopes(
        stage: PreparedStage,
        current: readonly ResolvedScope[],
        next: readonly ResolvedScope[],
    ): Promise<void> {
        const nextSet = new Set(next.map((item) => item.scope))
        const currentSet = new Set(current.map((item) => item.scope))
        const toRemove = current
            .filter((item) => !nextSet.has(item.scope))
            .map((item) => join(stage.hostStagePath, item.scope))
        const toAdd = next
            .filter((item) => !currentSet.has(item.scope))
            .sort((a, b) => a.scope.length - b.scope.length)
        await unmountAll(toRemove, timeoutMs)
        const mounted: string[] = []
        try {
            for (const item of toAdd) {
                const target = join(stage.hostStagePath, item.scope)
                await runMountCommand('mount', ['--bind', item.hostPath, target], timeoutMs)
                mounted.push(target)
            }
        } catch (error) {
            await unmountAll(mounted, timeoutMs).catch(() => undefined)
            throw error
        }
    }

    /** Unmount all currently active writable scopes while keeping the base read-only stage mounted. */
    async function clearScopes(stage: PreparedStage, current: readonly ResolvedScope[]): Promise<void> {
        const targets = current.map((item) => join(stage.hostStagePath, item.scope))
        await unmountAll(targets, timeoutMs)
    }

    /** Unmount any remaining submounts plus the base stage and remove the empty staging directory. */
    async function teardownStage(stage: PreparedStage, current: readonly ResolvedScope[]): Promise<void> {
        const active = await listActiveMountsUnder(stage.hostStagePath)
        const declared = current.map((item) => join(stage.hostStagePath, item.scope))
        await unmountAll([...active, ...declared, stage.hostStagePath], timeoutMs)
        await removeEmptyDir(stage.hostStagePath)
    }

    /** Unmount all orphaned staging mounts under dataDir/.sandbox-mounts and prune empty directories. */
    async function reconcileHome(dataDir: string): Promise<number> {
        const root = stageRootDir(dataDir)
        const mounts = await listActiveMountsUnder(root)
        await unmountAll(mounts, timeoutMs)
        try {
            const entries = await readdir(root)
            for (const entry of entries) {
                await removeEmptyDir(join(root, entry))
            }
            await removeEmptyDir(root)
        } catch {
            // Directory does not exist yet.
        }
        return mounts.length
    }

    return { mode: 'rslave', prepareStage, syncScopes, clearScopes, teardownStage, reconcileHome }
}

/** Probe whether the current Linux host has CAP_SYS_ADMIN permission for shared rslave staging mounts. */
export async function probeLinuxRslaveSupport(dataDir: string, timeoutMs = 5_000): Promise<boolean> {
    if (process.platform !== 'linux') {
        return false
    }
    const probeRoot = stageRootDir(dataDir)
    const src = join(probeRoot, `.probe-src-${process.pid}`)
    const dst = join(probeRoot, `.probe-dst-${process.pid}`)
    try {
        await mkdir(src, { recursive: true })
        await mkdir(dst, { recursive: true })
        await runMountCommand('mount', ['--bind', src, dst], timeoutMs)
        await runMountCommand('mount', ['-o', 'remount,bind,ro', dst], timeoutMs)
        await runMountCommand('mount', ['--make-shared', dst], timeoutMs)
        await unmountWithRetry(dst, timeoutMs)
        return true
    } catch {
        await unmountWithRetry(dst, timeoutMs).catch(() => undefined)
        return false
    } finally {
        await removeEmptyDir(dst)
        await removeEmptyDir(src)
        await removeEmptyDir(probeRoot)
    }
}

/** Resolve the active MountController from sandbox config, probing Linux capabilities in auto mode. */
export async function resolveMountController(
    config: Pick<SandboxConfig, 'mount_mode' | 'host_data_dir' | 'cleanup_timeout_ms'>,
    dataDir: string,
): Promise<MountController | undefined> {
    if (config.mount_mode === 'recreate') {
        return undefined
    }
    if (config.mount_mode === 'rslave' && process.platform !== 'linux') {
        throw runtimeError('SANDBOX_MOUNT', 'Sandbox mount_mode "rslave" requires a Linux host')
    }
    if (config.mount_mode === 'rslave') {
        return createLinuxRslaveMountController({
            dataDir,
            hostDataDir: config.host_data_dir,
            timeoutMs: config.cleanup_timeout_ms,
        })
    }
    const supported = await probeLinuxRslaveSupport(dataDir, Math.min(config.cleanup_timeout_ms, 5_000))
    if (!supported) {
        return undefined
    }
    return createLinuxRslaveMountController({
        dataDir,
        hostDataDir: config.host_data_dir,
        timeoutMs: config.cleanup_timeout_ms,
    })
}
