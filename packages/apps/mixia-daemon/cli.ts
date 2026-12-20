import { join } from 'node:path'
import { isRpcFailure } from 'mixia-rpc'
import { loadDaemonConfig } from './config/load.js'
import { initializeHome } from './init/home.js'
import { readLogEntries } from './logging/read.js'
import { status, stopDaemon, stoppedStatus } from './management/control.js'
import { parseDaemonOptions, usage, type DaemonCommand, type LogCommandFilters } from './startup/arguments.js'
import { launchBackground } from './startup/background.js'
import { resolveHome } from './startup/directory.js'
import { runDaemon } from './startup/serve.js'

/** Emit a single JSON record for management clients. Server diagnostics remain on stderr. */
function report(result: unknown) {
    process.stdout.write(JSON.stringify(result) + '\n')
}

/** Validate the edited settings before draining and replacing an existing daemon. */
async function restart(home: string) {
    await loadDaemonConfig(home)
    await stopDaemon(home)
    report(await launchBackground(home))
}

/** Exhaustively map each supported CLI subcommand to its execution handler. */
const handlers: Record<
    DaemonCommand,
    (home: string, detach: boolean, filters: LogCommandFilters) => Promise<void> | void
> = {
    /** Scaffold missing home and daemon configuration files without starting a process. */
    init: async (home) => {
        await initializeHome(home)
        console.error('Initialized Mixia home ' + home)
    },
    /** Launch the daemon either detached in the background or attached in the foreground. */
    run: async (home, detach) => (detach ? report(await launchBackground(home)) : runDaemon(home)),
    /** Print the live or stopped daemon status snapshot as JSON. */
    status: async (home) => report(await status(home)),
    /** Validate settings, stop the current daemon and launch a fresh background instance. */
    restart: (home) => restart(home),
    /** Gracefully drain and stop any running daemon instance for the home. */
    stop: async (home) => {
        await stopDaemon(home)
        report(stoppedStatus(home))
    },
    /** Read filtered recent logs directly from $DATA_DIR/logs (works even when daemon is stopped). */
    logs: async (home, _, filters) => report(await readLogEntries(join(home, 'logs'), filters)),
}

/** Select the target home and run one foreground or management command. */
async function main() {
    const options = parseDaemonOptions()
    if (options.command === 'help') {
        console.error(usage)
        return
    }
    const home = await resolveHome(options.path, options.command !== 'run' && options.command !== 'init')
    const { category, level, limit } = options
    return handlers[options.command](home, options.detach, { category, level, limit })
}

/** Explain known failures to the terminal or detached parent without exposing raw credentials. */
function failureMessage(error: unknown) {
    if (isRpcFailure(error)) {
        return error.message
    }
    const code = (error as NodeJS.ErrnoException)?.code
    if (code?.startsWith('ERR_PARSE_ARGS')) {
        return usage
    }
    return 'Command failed (' + (code ?? 'INTERNAL') + ')'
}

try {
    await main()
} catch (error) {
    const reason = failureMessage(error)
    console.error('mixia-daemon: ' + reason)
    process.send?.({ ready: false, error: reason })
    process.exitCode = 1
}
