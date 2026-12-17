import * as fs from 'node:fs'
import { check, inspect, revision, nonempty as str, string, type Storage } from 'mixia-core'
import { tool } from './definition.js'

/** Provide metadata, directory listing, transfer and recovery operations for one workspace. */
export function entryTools(storage: Storage) {
    return [
        tool('list', 'List directory, use . for root.', {}, (_, id, p) =>
            fs.readdirSync(storage.file(id, p)),
        ),
        tool('stat', 'Get metadata and revision.', {}, (_, id, p) => {
            const file = storage.file(id, p)
            const stat = inspect(file)
            check(stat, 'Missing path')
            return {
                directory: stat.isDirectory(),
                bytes: stat.size,
                modified: stat.mtimeMs,
                revision: stat.isFile() ? revision(file) : undefined,
            }
        }),
        ...['copy', 'move'].map((op) =>
            tool(op, op + ' within one workspace to a new path.', { destination: str }, (a, id, p, c) =>
                storage.transfer(id, p, id, string(a.destination), c.task.tid, op === 'move'),
            ),
        ),
        tool('recycle', 'Move to recovery storage.', {}, (_, id, p, c) => storage.recycle(id, p, c.task.tid)),
    ]
}
