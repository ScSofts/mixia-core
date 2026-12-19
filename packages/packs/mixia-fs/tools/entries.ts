import * as fs from 'node:fs/promises'
import { z } from 'zod'
import { check, inspect, scanFile, nonempty as str, string, type Storage } from 'mixia-core'
import { tool } from './definition.js'

/** Provide metadata, directory listing, transfer and recovery operations for one workspace. */
export function entryTools(storage: Storage) {
    return [
        tool('list', 'List directory, use . for root.', {}, (_, id, p) =>
            storage.read(id, p, (file) => fs.readdir(file)),
        ),
        tool(
            'stat',
            'Get metadata and SHA-256 revision. Set include_revision to false to skip hashing.',
            { include_revision: z.boolean().optional() },
            (a, id, p) =>
                storage.read(id, p, async (file) => {
                    const stat = await inspect(file)
                    check(stat, 'Missing path')
                    return {
                        directory: stat.isDirectory(),
                        bytes: stat.size,
                        modified: stat.mtimeMs,
                        revision:
                            stat.isFile() && a.include_revision !== false
                                ? (await scanFile(file, 0, 0, true)).revision
                                : undefined,
                    }
                }),
        ),
        ...['copy', 'move'].map((op) =>
            tool(op, op + ' within one workspace to a new path.', { destination: str }, (a, id, p, c) =>
                storage.transfer(id, p, id, string(a.destination), c.task.tid, op === 'move', c.signal),
            ),
        ),
        tool('recycle', 'Move to recovery storage.', {}, (_, id, p, c) =>
            storage.recycle(id, p, c.task.tid, c.signal),
        ),
    ]
}
