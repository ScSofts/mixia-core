import { isRpcFailure } from 'mixia-rpc'
import { loadDaemonConfig } from './config/load.js'
import { initializeHome } from './init/home.js'
import { status, stopDaemon, stoppedStatus } from './management/control.js'
import { parseDaemonOptions, usage } from './startup/arguments.js'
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

/** Select the target home and run one foreground or management command. */
async function main() {
    const options = parseDaemonOptions()
    if (options.command === 'help') {
        console.error(usage)
        return
    }
    const home = await resolveHome(options.path, options.command !== 'run' && options.command !== 'init')
    switch (options.command) {
        case 'init':
            await initializeHome(home)
            console.error('Initialized Mixia home ' + home)
            return
        case 'run':
            return options.detach ? report(await launchBackground(home)) : runDaemon(home)
        case 'status':
            return report(await status(home))
        case 'restart':
            return restart(home)
        case 'stop':
            await stopDaemon(home)
            return report(stoppedStatus(home))
    }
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
