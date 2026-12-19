import { isRpcFailure } from 'mixia-rpc'
import { acquireDaemonLease } from './config/lease.js'
import { createDaemon } from './daemon.js'
import { initializeHome } from './init/home.js'
import { isLoopbackHost } from './security/auth.js'
import { parseDaemonOptions, usage } from './startup/arguments.js'

/** Resolve the target Mixia home directory from --path, MIXIA_HOME or default .mixia. */
function resolveTargetDirectory(pathFlag?: string): string {
    const directory = pathFlag ?? process.env.MIXIA_HOME ?? '.mixia'
    return directory.trim() || '.mixia'
}

/** Run help, full Mixia home initialization, or the supervised daemon server. */
async function main() {
    const options = parseDaemonOptions()
    if (options.help) {
        console.error(usage)
        return
    }
    const directory = resolveTargetDirectory(options.path)
    if (options.init) {
        const result = await initializeHome(directory, {
            host: options.host,
            port: options.port,
            allowRemote: options.allowRemote,
            workspace: options.workspace,
            coreEntry: options.coreEntry,
        })
        console.error('Initialized Mixia home ' + result.root)
        console.error('Daemon config: ' + result.daemonConfig)
        console.error('Auth token file: ' + result.tokenFile)
        console.error('Secrets file: ' + result.secretsFile)
        return
    }

    const daemon = await createDaemon({
        directory,
        host: options.host,
        port: options.port,
        allowRemote: options.allowRemote,
        workspace: options.workspace,
        coreEntry: options.coreEntry,
    })

    if (!isLoopbackHost(daemon.config.network.host) && !daemon.config.network.tls) {
        console.error(
            'mixia-daemon: warning — listening on non-loopback host without TLS; place behind a TLS reverse proxy or configure [network.tls].',
        )
    }

    const release = await acquireDaemonLease(daemon.config.paths.daemonDir)
    let stopping = false
    /** Placeholder resolver replaced synchronously by the shutdown promise below. */
    let resolveStop: () => void = () => undefined
    const stopped = new Promise<void>((resolve) => {
        resolveStop = resolve
    })

    /** Trigger a single graceful shutdown on SIGINT or SIGTERM. */
    function onSignal() {
        if (stopping) {
            return
        }
        stopping = true
        resolveStop()
    }

    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    try {
        const bound = await daemon.start()
        console.error(`mixia-daemon listening on ${bound.url} (home: ${daemon.config.paths.root})`)
        console.error(`mixia-daemon bearer token file: ${daemon.config.paths.tokenFile}`)
        await stopped
        await daemon.close()
    } finally {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
        await release()
    }
}

try {
    await main()
} catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    const reason = isRpcFailure(error)
        ? error.message
        : code?.startsWith('ERR_PARSE_ARGS')
          ? usage
          : 'Startup failed (' + (code ?? 'INTERNAL') + ')'
    console.error('mixia-daemon: ' + reason)
    process.exitCode = 1
}
