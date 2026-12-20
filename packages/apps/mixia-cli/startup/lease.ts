import { unlinkSync } from 'node:fs'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { check, resolvePath } from 'mixia-core'

/** Claim exclusive CLI ownership and return a function that releases the lease. */
export async function acquireHome(directory: string) {
    const base = resolve(directory)
    await mkdir(base, { recursive: true })
    const path = await resolvePath(base, '.cli.pid')

    /** Create the process marker exclusively to avoid simultaneous owners. */
    const claim = () => writeFile(path, String(process.pid), { flag: 'wx', mode: 0o600 })
    try {
        await claim()
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw error
        }
        const pid = Number(await readFile(path, 'utf8'))
        check(Number.isSafeInteger(pid) && pid > 0, 'Invalid Mixia lease')
        let stale = false
        try {
            process.kill(pid, 0)
        } catch (error) {
            stale = (error as NodeJS.ErrnoException).code === 'ESRCH'
        }
        check(stale, 'Another Mixia CLI is using this home')
        await unlink(path)
        await claim()
    }

    /** The synchronous exit hook is the last resort when Node cannot await cleanup. */
    const onExit = () => {
        try {
            unlinkSync(path)
        } catch {
            // Ignore already-removed lease files during process exit.
        }
    }
    process.once('exit', onExit)
    /** Release the marker during ordinary asynchronous shutdown. */
    return async () => {
        process.off('exit', onExit)
        try {
            await unlink(path)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error
            }
        }
    }
}
