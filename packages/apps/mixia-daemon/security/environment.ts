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

/** Forward only transport settings. The core reads its provider from config.toml. */
export function buildCoreEnvironment(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    ALLOWED_TRANSPORT_KEYS.forEach((key) => {
        if (baseEnv[key] !== undefined) {
            env[key] = baseEnv[key]
        }
    })
    return env
}
