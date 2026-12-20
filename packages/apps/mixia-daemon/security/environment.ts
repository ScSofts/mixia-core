import { AGENT_TRANSPORT_ENV_KEYS, filterEnvironment } from 'mixia-core'

const HOST_PATH_KEYS = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP'] as const

/** Safe host runtime, path and proxy variables forwarded to a supervised external core child. */
export const ALLOWED_TRANSPORT_KEYS: readonly string[] = [...HOST_PATH_KEYS, ...AGENT_TRANSPORT_ENV_KEYS]

/** Forward only transport settings. The core reads its provider from config.toml. */
export function buildCoreEnvironment(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return filterEnvironment(ALLOWED_TRANSPORT_KEYS, baseEnv)
}
