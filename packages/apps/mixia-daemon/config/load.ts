import { lstat, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parse } from 'smol-toml'
import { checkRpc, rpcError } from 'mixia-rpc'
import {
    daemonTomlSchema,
    resolveDaemonSettings,
    type DaemonSettingsOverrides,
    type LoggingConfig,
    type NetworkConfig,
    type SandboxConfig,
    type SupervisorConfig,
} from './schema.js'
import { MIN_TOKEN_LENGTH } from '../security/auth.js'

/** Runtime CLI or programmatic overrides applied on top of daemon.toml. */
export interface DaemonConfigOverrides extends DaemonSettingsOverrides {
    token?: string
    coreEntry?: string
}

/** Resolved filesystem paths owned by a Mixia home and its daemon directory. */
export interface DaemonPaths {
    root: string
    coreConfig: string
    daemonDir: string
    daemonConfig: string
    tokenFile: string
    versionsFile: string
    stateFile: string
    logsDir: string
}

/** Complete validated configuration required to launch mixia-daemon. */
export interface LoadedDaemonConfig {
    paths: DaemonPaths
    network: NetworkConfig
    supervisor: SupervisorConfig
    logging: LoggingConfig
    sandbox: SandboxConfig
    token: string
    coreEntry?: string
}

/** Check whether a filesystem path exists and is a regular file. */
async function isRegularFile(filePath: string): Promise<boolean> {
    try {
        return (await lstat(filePath)).isFile()
    } catch {
        return false
    }
}

/** Decode and validate daemon.toml, reporting parse or schema issues as CONFIG errors. */
function parseDaemonToml(raw: string, filePath: string) {
    let decoded: unknown
    try {
        decoded = parse(raw)
    } catch {
        throw rpcError('CONFIG', 'Invalid TOML in ' + filePath)
    }
    const parsed = daemonTomlSchema.safeParse(decoded)
    if (!parsed.success) {
        throw rpcError(
            'CONFIG',
            'Invalid daemon configuration in ' + filePath + ': ' + parsed.error.issues[0]?.message,
        )
    }
    return parsed.data
}

/** Load the bearer token from explicit override, environment or auth.token file and enforce length. */
async function loadBearerToken(tokenFile: string, override?: string): Promise<string> {
    const raw =
        override ??
        process.env.MIXIA_DAEMON_TOKEN ??
        ((await isRegularFile(tokenFile)) ? (await readFile(tokenFile, 'utf8')).trim() : '')
    const token = raw.trim()
    checkRpc(
        token.length >= MIN_TOKEN_LENGTH,
        `Bearer token must be at least ${MIN_TOKEN_LENGTH} characters (check ${tokenFile} or MIXIA_DAEMON_TOKEN)`,
        'CONFIG',
    )
    return token
}

/**
 * Load and validate daemon.toml, bearer authentication token and resolved home paths.
 * Requires prior initialization via mixia-daemon init --path $DATA_DIR.
 */
export async function loadDaemonConfig(
    directory: string,
    overrides: DaemonConfigOverrides = {},
): Promise<LoadedDaemonConfig> {
    checkRpc(typeof directory === 'string' && directory.trim().length > 0, 'Invalid data directory', 'CONFIG')
    const root = resolve(directory)
    const daemonDir = join(root, 'daemon')
    const paths: DaemonPaths = {
        root,
        coreConfig: join(root, 'config.toml'),
        daemonDir,
        daemonConfig: join(daemonDir, 'daemon.toml'),
        tokenFile: join(daemonDir, 'auth.token'),
        versionsFile: join(daemonDir, 'versions.json'),
        stateFile: join(daemonDir, 'state.json'),
        logsDir: join(root, 'logs'),
    }

    if (!(await isRegularFile(paths.coreConfig)) || !(await isRegularFile(paths.daemonConfig))) {
        throw rpcError(
            'CONFIG',
            'Missing initialized Mixia home at ' + root + '. Run mixia-daemon init --path "$DATA_DIR"',
        )
    }

    const base = parseDaemonToml(await readFile(paths.daemonConfig, 'utf8'), paths.daemonConfig)
    const settings = resolveDaemonSettings(overrides, base)
    const token = await loadBearerToken(paths.tokenFile, overrides.token)
    return {
        paths,
        ...settings,
        token,
        coreEntry: overrides.coreEntry ? resolve(overrides.coreEntry) : undefined,
    }
}
