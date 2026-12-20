import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { checkRpc } from 'mixia-rpc'
import { daemonOwner, isPidStale } from '../config/lease.js'
import { generateToken } from '../security/auth.js'
import type { MixiaDaemon } from '../daemon.js'

const instanceSchema = z.strictObject({
    id: z.uuid(),
    pid: z.int().positive(),
    token: z.string().regex(/^[0-9a-f]{64}$/),
    timeout: z.int().positive(),
})

/** Private per-launch credentials. The random ID selects a local pipe and timeout bounds stop in ms. */
export type Instance = z.infer<typeof instanceSchema>

/** Bind control requests to this launch independently of the configured HTTP listener and TLS. */
export function createInstance(daemon: MixiaDaemon): Instance {
    const { drain_timeout_ms, kill_grace_ms } = daemon.config.supervisor
    return {
        id: randomUUID(),
        pid: process.pid,
        token: generateToken(),
        timeout: drain_timeout_ms + 2 * kill_grace_ms + 10000,
    }
}

/** Derive a local-only IPC endpoint from a validated ID, independent of home path length. */
export function controlPipe(id: string) {
    return process.platform === 'win32' ? '\\\\.\\pipe\\mixia-' + id : '/tmp/mixia-' + id + '.sock'
}

/** Name the restricted discovery file inside this daemon's home. */
export function controlFile(home: string) {
    return join(home, 'daemon', 'control.json')
}

/** Treat missing or dead owners as stopped. Never send termination signals based on a PID file. */
export async function liveOwner(home: string) {
    try {
        const pid = await daemonOwner(join(home, 'daemon'))
        return isPidStale(pid) ? undefined : pid
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
        }
        return undefined
    }
}

/** Require the control channel and live lease to identify the same daemon before connecting. */
export async function readInstance(home: string) {
    const pid = await liveOwner(home)
    if (!pid) {
        return undefined
    }
    const raw = await readFile(controlFile(home), 'utf8').catch(() => '')
    checkRpc(raw, 'Daemon is starting or stopping. Retry shortly.', 'BUSY')
    const parsed = instanceSchema.safeParse(JSON.parse(raw))
    checkRpc(
        parsed.success && parsed.data.pid === pid,
        'Daemon control record does not match its lease',
        'BUSY',
    )
    return parsed.data
}
