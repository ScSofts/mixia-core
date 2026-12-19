import { copyFile, constants, lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkRpc, rpcError } from 'mixia-rpc'
import { defaultDaemonToml } from '../config/schema.js'
import { generateToken } from '../security/auth.js'

const templateDir = fileURLToPath(new URL('../../template/', import.meta.url))
const bundledCoreEntry = fileURLToPath(new URL('../../../mixia-cli/bin.js', import.meta.url))

/** Options customizing default daemon scaffolding created during home initialization. */
export interface InitializeHomeOptions {
    host?: string
    port?: number
    allowRemote?: boolean
    workspace?: string
    coreEntry?: string
}

/** Summarizes the initialized Mixia home and daemon file paths. */
export interface InitializedHome {
    root: string
    daemonDir: string
    daemonConfig: string
    secretsFile: string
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

/** Recursively install missing template files and write config.toml last so retries remain safe. */
async function installDirectory(from: string, to: string) {
    const existing = await inspectPath(to)
    checkRpc(!existing || existing.isDirectory(), 'Expected directory ' + to, 'CONFIG')
    if (!existing) {
        await mkdir(to, { mode: 0o700 })
    }
    const names = (await readdir(from)).sort(
        (a, b) => Number(a === 'config.toml') - Number(b === 'config.toml'),
    )
    for (const name of names) {
        const source = join(from, name)
        const install = (await inspectPath(source))?.isDirectory() ? installDirectory : installFile
        await install(source, join(to, name))
    }
}

/** Write a missing daemon file exclusively with restricted permissions while preserving edits. */
async function ensureFile(target: string, content: string, mode: number) {
    const existing = await inspectPath(target)
    checkRpc(!existing || existing.isFile(), 'Expected file ' + target, 'CONFIG')
    if (!existing) {
        await writeFile(target, content, { flag: 'wx', mode })
    }
}

/** Validate a nonempty target home directory string and resolve it to an absolute path. */
function resolveHomeDirectory(directory: string): string {
    if (typeof directory !== 'string' || !directory.trim()) {
        throw rpcError('CONFIG', 'Invalid data directory')
    }
    return resolve(directory)
}

/** Prepare the Mixia core data directory and return its absolute path after template installation. */
export async function initializeData(directory: string): Promise<string> {
    const root = resolveHomeDirectory(directory)
    await mkdir(root, { recursive: true, mode: 0o700 })
    await installDirectory(templateDir, root)
    return root
}

/**
 * Initialize both the Mixia core data directory and daemon-managed configuration,
 * private secrets file, bearer token and initial core version registry.
 * Preserves existing user files when run again.
 */
export async function initializeHome(
    directory: string,
    options: InitializeHomeOptions = {},
): Promise<InitializedHome> {
    const root = await initializeData(directory)
    const daemonDir = join(root, 'daemon')
    const existingDir = await inspectPath(daemonDir)
    checkRpc(!existingDir || existingDir.isDirectory(), 'Expected directory ' + daemonDir, 'CONFIG')
    if (!existingDir) {
        await mkdir(daemonDir, { mode: 0o700 })
    }

    const daemonConfig = join(daemonDir, 'daemon.toml')
    const secretsFile = join(daemonDir, 'secrets.env')
    const tokenFile = join(daemonDir, 'auth.token')
    const versionsFile = join(daemonDir, 'versions.json')
    const entry = resolve(options.coreEntry ?? defaultCoreEntry())

    const initialVersions = {
        active: 'local',
        targets: {
            local: {
                id: 'local',
                command: process.execPath,
                entry,
                args: [],
                label: 'default-local',
                registered_at: Date.now(),
            },
        },
    }

    await ensureFile(
        secretsFile,
        '# Mixia daemon-managed provider secrets (chmod 600).\n# OPENAI_API_KEY=\n# MIXIA_CHAT_KEY=\n',
        0o600,
    )
    await ensureFile(tokenFile, generateToken(32) + '\n', 0o600)
    await ensureFile(versionsFile, JSON.stringify(initialVersions, null, 2) + '\n', 0o600)
    await ensureFile(daemonConfig, defaultDaemonToml(options), 0o600)

    return { root, daemonDir, daemonConfig, secretsFile, tokenFile, versionsFile }
}
