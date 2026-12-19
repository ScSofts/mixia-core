import { nonempty, isRuntimeError, validate } from 'mixia-core'
import { initializeData, loadConfiguration } from 'mixia-config'
import { cli } from './cli.js'
import { acquireHome } from './startup/lease.js'
import { parseOptions, usage } from './startup/arguments.js'
import { createServer } from './startup/server.js'

/** Parse startup options and run initialization, help or the leased agent server. */
async function main() {
    const values = parseOptions()
    if (values.help) {
        return console.error(usage)
    }
    const directory = values.path ?? validate(nonempty, process.env.MIXIA_HOME ?? '.mixia', 'MIXIA_HOME')
    if (values.init) {
        const root = await initializeData(directory)
        console.error('Initialized Mixia data directory ' + root)
        return
    }

    // Read and validate before acquiring a lease or creating any storage.
    const config = await loadConfiguration(directory)
    const release = await acquireHome(config.paths.root)
    const shutdown = new AbortController()

    /** Forward a process termination signal to the server cancellation controller. */
    const stop = () => shutdown.abort()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    try {
        const runtime = await createServer(config)
        await cli(
            runtime,
            values.workspace ?? config.workspace,
            process.stdin,
            process.stdout,
            shutdown.signal,
        )
    } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        await release()
    }
}

try {
    await main()
} catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    const reason = isRuntimeError(error)
        ? error.message
        : code?.startsWith('ERR_PARSE_ARGS')
          ? usage
          : 'Startup failed (' + (code ?? 'INTERNAL') + ')'
    console.error('mixia: ' + reason)
    process.exitCode = 1
}
