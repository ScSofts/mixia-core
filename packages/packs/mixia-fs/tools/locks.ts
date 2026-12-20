import { offsetSchema as num, type Storage } from 'mixia-core'
import { tool } from './definition.js'

/** Expose task-owned locking, release and listing within the configured timeout. */
export function lockTools(storage: Storage) {
    return [
        tool(
            'lock',
            'Reserve a file or directory tree across calls. Mutations also lock their targets automatically.',
            { timeout: num.optional() },
            async (a, id, p, c) => {
                await storage.writablePathCheck(id, p)
                const wait = a.timeout ?? c.lockTimeout
                const timeout = num.parse(wait)
                return storage.locks.acquire(id, p, c.task.tid, Math.min(timeout, c.lockTimeout), c.signal)
            },
        ),
        tool('unlock', 'Release your lock.', {}, (_, id, p, c) => storage.locks.release(c.task.tid, id, p)),
        tool('locks', 'List locks.', {}, (_, id) => storage.locks.list(id)),
    ]
}
