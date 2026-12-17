import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { check, resolvePath } from 'mixia-core'

/** Claim exclusive CLI ownership and return a function that releases the lease. */
export function acquireHome(directory: string) {
    const base = resolve(directory)
    mkdirSync(base, { recursive: true })
    const path = resolvePath(base, '.cli.pid')

    /** Create the process marker exclusively to avoid simultaneous owners. */
    const claim = () => writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 })
    try {
        claim()
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw error
        }
        const pid = Number(readFileSync(path, 'utf8'))
        check(Number.isSafeInteger(pid) && pid > 0, 'Invalid Mixia lease')
        let stale = false
        try {
            process.kill(pid, 0)
        } catch (error) {
            stale = (error as NodeJS.ErrnoException).code === 'ESRCH'
        }
        check(stale, 'Another Mixia CLI is using this home')
        unlinkSync(path)
        claim()
    }

    /** Remove the marker and unregister process-exit cleanup. */
    const release = () => {
        process.off('exit', release)
        unlinkSync(path)
    }
    process.once('exit', release)
    return release
}
