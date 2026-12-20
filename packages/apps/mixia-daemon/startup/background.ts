import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { rpcError } from 'mixia-rpc'
import { z } from 'zod'
import { warnRemote } from './warning.js'

const startupMessage = z.discriminatedUnion('ready', [
    z.strictObject({
        ready: z.literal(true),
        status: z.object({ running: z.literal(true), pid: z.int().positive(), url: z.url() }).passthrough(),
    }),
    z.strictObject({ ready: z.literal(false), error: z.string() }),
])

/** Return only after the child has bound its gateway and published its control endpoint. */
export function launchBackground(home: string) {
    const entry = fileURLToPath(new URL('../cli.js', import.meta.url))
    const child = spawn(process.execPath, [entry, 'run', '--path', home], {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    return new Promise<unknown>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', () => reject(rpcError('INTERNAL', 'Detached daemon exited before startup')))
        child.once('message', (raw) => {
            const message = startupMessage.safeParse(raw)
            if (child.connected) {
                child.disconnect()
            }
            child.unref()
            if (!message.success) {
                reject(rpcError('INTERNAL', 'Invalid daemon startup response'))
                return
            }
            if (!message.data.ready) {
                reject(rpcError('CONFIG', message.data.error))
                return
            }
            const address = new URL(message.data.status.url)
            warnRemote(address.hostname, address.protocol === 'https:')
            resolve(message.data.status)
        })
    })
}
