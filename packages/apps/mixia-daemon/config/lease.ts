import { unlinkSync } from 'node:fs'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { checkRpc } from 'mixia-rpc'

/** Check whether an OS process with the given PID is no longer running. */
export function isPidStale(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return false
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
}

/** Read a validated lease owner, leaving stale PID detection to the caller. */
export async function daemonOwner(daemonDir: string) {
    const pid = Number(await readFile(join(daemonDir, '.daemon.pid'), 'utf8'))
    checkRpc(Number.isSafeInteger(pid) && pid > 0, 'Invalid Mixia daemon lease', 'CONFIG')
    return pid
}

/** Claim exclusive daemon ownership over a daemon state directory and return a release callback. */
export async function acquireDaemonLease(daemonDir: string): Promise<() => Promise<void>> {
    const base = resolve(daemonDir)
    await mkdir(base, { recursive: true, mode: 0o700 })
    const leasePath = join(base, '.daemon.pid')

    /** Atomically create the PID lease file with owner-only permissions. */
    const claim = () => writeFile(leasePath, String(process.pid), { flag: 'wx', mode: 0o600 })
    try {
        await claim()
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw error
        }
        const pid = await daemonOwner(base)
        checkRpc(isPidStale(pid), 'Another Mixia daemon is supervising this home', 'BUSY')
        await unlink(leasePath)
        await claim()
    }

    /** Last-resort synchronous cleanup if the process exits abruptly without awaiting release. */
    const onExit = () => {
        try {
            unlinkSync(leasePath)
        } catch {
            return
        }
    }
    process.once('exit', onExit)

    /** Release the daemon PID lease cleanly during normal asynchronous shutdown. */
    return async () => {
        process.off('exit', onExit)
        try {
            await unlink(leasePath)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error
            }
        }
    }
}
