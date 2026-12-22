import { copyFile, constants, lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkRpc, rpcError } from 'mixia-rpc'
import { initialConfiguration } from 'mixia-config'
import { defaultDaemonToml, type DaemonSettingsOverrides } from '../config/schema.js'
import { ensureLogDirectories } from '../logging/store.js'
import { generateToken } from '../security/auth.js'
import { initialRegistry } from '../versions/registry.js'

const templateDir = fileURLToPath(new URL('../../template/', import.meta.url))
const bundledCoreEntry = fileURLToPath(new URL('../../../mixia-cli/bin.js', import.meta.url))

/** Options customizing default daemon scaffolding created during home initialization. */
export interface InitializeHomeOptions extends DaemonSettingsOverrides {
    coreEntry?: string
}

/** Summarizes the initialized Mixia home and daemon file paths. */
export interface InitializedHome {
    root: string
    daemonDir: string
    daemonConfig: string
    tokenFile: string
    versionsFile: string
}

/** Return the resolved path to the bundled monorepo mixia-cli entry script. */
export function defaultCoreEntry(): string {
    return resolve(bundledCoreEntry)
}

/** Inspect a filesystem path without following symlinks, returning undefined if absent. */
async function inspectPath(target: string) {
    try {
        return await lstat(target)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined
        }
        throw error
    }
}

/** Copy one missing template file without replacing existing user edits. */
async function installFile(from: string, to: string) {
    const existing = await inspectPath(to)
    checkRpc(!existing || existing.isFile(), 'Expected file ' + to, 'CONFIG')
    if (!existing) {
        await copyFile(from, to, constants.COPYFILE_EXCL)
    }
}

/** Require a real directory before installing any files beneath it. */
async function ensureDirectory(to: string, mode = 0o700) {
    const existing = await inspectPath(to)
    checkRpc(!existing || existing.isDirectory(), 'Expected directory ' + to, 'CONFIG')
    if (!existing) {
        await mkdir(to, { mode })
    }
}

/** Copy editable instructions, skills and abilities without replacing existing user content. */
async function installDirectory(from: string, to: string, mode = 0o700) {
    await ensureDirectory(to, mode)
    const names = await readdir(from)
    for (const name of names) {
        const source = join(from, name)
        const target = join(to, name)
        const isDir = (await inspectPath(source))?.isDirectory()
        const childMode = name === 'global' ? 0o755 : 0o700
        await (isDir ? installDirectory(source, target, childMode) : installFile(source, target))
    }
}

/** Write a missing private file exclusively while preserving user edits. */
async function ensureFile(target: string, content: string) {
    const existing = await inspectPath(target)
    checkRpc(!existing || existing.isFile(), 'Expected file ' + target, 'CONFIG')
    if (!existing) {
        await writeFile(target, content, { flag: 'wx', mode: 0o600 })
    }
}

/** Validate a nonempty target home directory string and resolve it to an absolute path. */
function resolveHomeDirectory(directory: string): string {
    if (typeof directory !== 'string' || !directory.trim()) {
        throw rpcError('CONFIG', 'Invalid data directory')
    }
    return resolve(directory)
}

/** Generate worker settings first so the root configuration marks a complete core installation. */
export async function initializeData(directory: string): Promise<string> {
    const root = resolveHomeDirectory(directory)
    const settings = initialConfiguration()
    await mkdir(root, { recursive: true, mode: 0o700 })
    await installDirectory(templateDir, root)
    const workers = join(root, 'workers')
    await ensureDirectory(workers)
    for (const worker of settings.workers) {
        const folder = join(workers, worker.id)
        await ensureDirectory(folder)
        await ensureFile(join(folder, 'SOUL.md'), worker.instructions + '\n')
        await ensureFile(join(folder, 'config.toml'), worker.toml)
    }
    await ensureFile(join(root, 'config.toml'), settings.toml)
    return root
}

/**
 * Initialize both the Mixia core data directory and daemon-managed configuration,
 * bearer token and initial core version registry.
 * Preserves existing user files when run again.
 */
export async function initializeHome(
    directory: string,
    options: InitializeHomeOptions = {},
): Promise<InitializedHome> {
    const toml = defaultDaemonToml(options)
    const root = await initializeData(directory)
    const daemonDir = join(root, 'daemon')
    await ensureDirectory(daemonDir)
    await ensureLogDirectories(join(root, 'logs'))

    const daemonConfig = join(daemonDir, 'daemon.toml')
    const tokenFile = join(daemonDir, 'auth.token')
    const versionsFile = join(daemonDir, 'versions.json')
    const entry = resolve(options.coreEntry ?? defaultCoreEntry())
    const mode = options.coreEntry ? 'external' : 'direct'

    await ensureFile(tokenFile, generateToken(32) + '\n')
    await ensureFile(versionsFile, JSON.stringify(initialRegistry(entry, mode), null, 2) + '\n')
    await ensureFile(daemonConfig, toml)

    return { root, daemonDir, daemonConfig, tokenFile, versionsFile }
}
