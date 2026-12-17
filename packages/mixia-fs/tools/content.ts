import { z } from 'zod'
import * as fs from 'node:fs'
import {
    readChunk,
    check,
    inspect,
    edit,
    bounded,
    contentRevision,
    offsetSchema as num,
    textEditFields,
    type Storage,
} from 'mixia-core'
import { tool } from './definition.js'

/** Provide bounded reads, revision-checked edits and exclusive file or directory creation. */
export function contentTools(storage: Storage) {
    return [
        tool('read', 'Read UTF-8, pass next as offset to continue.', { offset: num.optional() }, (a, id, p) =>
            readChunk(storage.file(id, p), a.offset),
        ),
        tool(
            'write',
            'Edit with expected revision. Range uses [start,end) byte offsets. Max 2048 bytes / 200 lines.',
            textEditFields,
            ({ revision, content, mode, start, end }, id, p, c) =>
                edit(storage.writable(id, p, c.task.tid), { revision, content, mode, start, end }),
        ),
        tool(
            'create',
            'Create file or directory. Max 2048 bytes / 200 lines.',
            { content: z.string().optional(), directory: z.boolean().optional() },
            (a, id, p, c) => {
                const file = storage.writable(id, p, c.task.tid)
                check(!inspect(file), 'Already exists')
                if (a.directory === true) {
                    return fs.mkdirSync(file)
                }
                const value = bounded(a.content ?? '')
                fs.writeFileSync(file, value, { flag: 'wx' })
                return { revision: contentRevision(value) }
            },
        ),
    ]
}
