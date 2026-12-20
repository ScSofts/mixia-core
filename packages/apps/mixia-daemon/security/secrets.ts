import { lstat, readFile } from 'node:fs/promises'
import { checkRpc, rpcError } from 'mixia-rpc'

/** Provider and pricing environment keys permitted to travel from secrets.env to mixia-cli. */
export const ALLOWED_SECRET_KEYS: readonly string[] = [
    'OPENAI_API_KEY',
    'MIXIA_CHAT_KEY',
    'MIXIA_CHAT_ENDPOINT',
    'MIXIA_MODEL',
    'MIXIA_INPUT_PRICE',
    'MIXIA_OUTPUT_PRICE',
]

/** List only commented, empty entries for permitted keys without reading environment values. */
export function initialSecrets() {
    return [
        '# Mixia daemon-managed provider secrets (chmod 600).',
        ...ALLOWED_SECRET_KEYS.map((key) => '# ' + key + '='),
        '',
    ].join('\n')
}

/** Safe host runtime, path and proxy variables forwarded to the supervised mixia-cli child. */
export const ALLOWED_TRANSPORT_KEYS: readonly string[] = [
    'PATH',
    'Path',
    'SystemRoot',
    'WINDIR',
    'HOME',
    'USERPROFILE',
    'TMPDIR',
    'TEMP',
    'TMP',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_USE_ENV_PROXY',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
]

const allowedSecretSet = new Set(ALLOWED_SECRET_KEYS)
const validEnvKey = /^[A-Z_][A-Z0-9_]*$/

/** Describes loaded daemon-managed secret entries without exposing values over APIs. */
export type SecretMap = Readonly<Record<string, string>>

/** Decode a double-quoted dotenv scalar value supporting standard escape sequences. */
function unescapeDoubleQuoted(raw: string): string {
    return raw.replace(/\\([nrt"\\])/g, (_match, char: string) => {
        if (char === 'n') {
            return '\n'
        }
        if (char === 'r') {
            return '\r'
        }
        if (char === 't') {
            return '\t'
        }
        return char
    })
}

/** Parse one scalar dotenv value supporting single quotes, double quotes and bare text. */
function parseScalarValue(raw: string, lineNumber: number): string {
    const trimmed = raw.trim()
    if (!trimmed) {
        return ''
    }
    if (trimmed.startsWith('"')) {
        checkRpc(
            trimmed.length >= 2 && trimmed.endsWith('"'),
            `Unterminated double quote on line ${lineNumber}`,
            'CONFIG',
        )
        return unescapeDoubleQuoted(trimmed.slice(1, -1))
    }
    if (trimmed.startsWith("'")) {
        checkRpc(
            trimmed.length >= 2 && trimmed.endsWith("'"),
            `Unterminated single quote on line ${lineNumber}`,
            'CONFIG',
        )
        return trimmed.slice(1, -1)
    }
    return trimmed
}

/** Parse one non-comment KEY=VALUE line from secrets.env. */
function parseEnvLine(line: string, lineNumber: number): [string, string] | undefined {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
        return undefined
    }
    const separator = trimmed.indexOf('=')
    checkRpc(separator > 0, `Malformed secrets.env entry on line ${lineNumber}`, 'CONFIG')
    const key = trimmed.slice(0, separator).trim()
    checkRpc(validEnvKey.test(key), `Invalid environment key "${key}" on line ${lineNumber}`, 'CONFIG')
    const value = parseScalarValue(trimmed.slice(separator + 1), lineNumber)
    return [key, value]
}

/** Parse UTF-8 KEY=VALUE contents from a daemon-managed secrets.env file. */
export function parseSecretsEnv(content: string): SecretMap {
    const entries: Record<string, string> = {}
    const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/)
    lines.forEach((line, index) => {
        const pair = parseEnvLine(line, index + 1)
        if (pair && pair[1].length > 0) {
            entries[pair[0]] = pair[1]
        }
    })
    return entries
}

/**
 * Load and validate secrets.env from disk.
 * Returns an empty map when the file is absent; rejects group/world-readable modes on POSIX.
 */
export async function loadSecretsFile(filePath: string): Promise<SecretMap> {
    let info
    try {
        info = await lstat(filePath)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return {}
        }
        throw error
    }
    checkRpc(info.isFile(), 'Expected regular secrets file ' + filePath, 'CONFIG')
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
        throw rpcError('CONFIG', `Secrets file ${filePath} must have owner-only permissions (0600)`)
    }
    return parseSecretsEnv(await readFile(filePath, 'utf8'))
}

/**
 * Build an allowlisted environment for the supervised mixia-cli process.
 * Forwards only safe transport variables and allowlisted provider secrets, never daemon auth tokens.
 */
export function buildCoreEnvironment(
    secrets: SecretMap,
    baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    ALLOWED_TRANSPORT_KEYS.forEach((key) => {
        if (baseEnv[key] !== undefined) {
            env[key] = baseEnv[key]
        }
    })
    ALLOWED_SECRET_KEYS.forEach((key) => {
        const value = secrets[key] ?? baseEnv[key]
        if (value !== undefined && value.length > 0) {
            env[key] = value
        }
    })
    return env
}

/** Return sorted configured secret key names without ever exposing secret values. */
export function summarizeSecrets(secrets: SecretMap): string[] {
    return Object.keys(secrets)
        .filter((key) => allowedSecretSet.has(key) && secrets[key]!.length > 0)
        .sort()
}
