import { once } from 'node:events'
import { acquireDaemonLease } from '../config/lease.js'
import { createDaemon, type MixiaDaemon } from '../daemon.js'
import { listenForCommands, runningStatus } from '../management/control.js'
import { warnRemote } from './warning.js'
import { rememberHome } from './directory.js'

/** Publish readiness after both listeners are usable. Keep foreground diagnostics off stdout. */
async function serve(daemon: MixiaDaemon, controller: AbortController) {
    const close = await listenForCommands(daemon, () => controller.abort())
    try {
        const status = runningStatus(daemon)
        await rememberHome(status.home)
        console.error(`mixia-daemon listening on ${status.url} (home: ${status.home})`)
        console.error('mixia-daemon bearer token file: ' + daemon.config.paths.tokenFile)
        process.send?.({ ready: true, status })
        if (!controller.signal.aborted) {
            await once(controller.signal, 'abort')
        }
    } finally {
        await close()
    }
}

/** Stop the gateway and supervisor even if local discovery fails during startup. */
async function runWithLease(daemon: MixiaDaemon, controller: AbortController) {
    await daemon.start()
    try {
        await serve(daemon, controller)
    } finally {
        await daemon.close()
    }
}

/** Hold exclusive ownership of the home through core startup, signal handling and graceful shutdown. */
export async function runDaemon(directory: string) {
    const daemon = await createDaemon({ directory })
    const { network, paths } = daemon.config
    warnRemote(network.host, Boolean(network.tls))
    const release = await acquireDaemonLease(paths.daemonDir)
    const controller = new AbortController()
    /** Route foreground termination signals through the same drain as the stop command. */
    const stop = () => controller.abort()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    try {
        await runWithLease(daemon, controller)
    } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        await release()
    }
}
