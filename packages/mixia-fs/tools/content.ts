import { z } from 'zod'
import * as fs from 'node:fs/promises'
import {
    readChunk,
    readText,
    check,
    inspect,
    edit,
    bounded,
    contentRevision,
    offsetSchema as num,
    textEditFields,
    viewDefaults,
    type Storage,
    type ViewPolicy,
} from 'mixia-core'
import { tool } from './definition.js'

/** Provide UTF-8 reads (full or chunked by offset), revision-checked edits and file creation. */
export function contentTools(storage: Storage, policy: ViewPolicy = viewDefaults) {
    /** Read a chunk when an explicit offset is provided, otherwise read full UTF-8 for view limiting. */
    function readFile(file: string, offset?: unknown) {
        if (offset !== undefined) {
            return readChunk(file, offset, policy)
        }
        return readText(file, policy.max_file_bytes)
    }

    return [
        tool(
            'read',
            'Read UTF-8 file. Omit offset to inspect via view syscalls, or pass a byte offset for a bounded chunk.',
            { offset: num.optional() },
            (a, id, p) => storage.read(id, p, (file) => readFile(file, a.offset)),
        ),
        tool(
            'write',
            'Edit with expected revision. Range uses [start,end) byte offsets. Subject to context.view byte/line limits.',
            textEditFields,
            ({ revision, content, mode, start, end }, id, p, c) =>
                storage.mutate(id, p, c.task.tid, (file) =>
                    edit(file, { revision, content, mode, start, end }, policy, c.signal),
                ),
        ),
        tool(
            'create',
            'Create file or directory. Initial content is subject to context.view byte/line limits.',
            { content: z.string().optional(), directory: z.boolean().optional() },
            (a, id, p, c) =>
                storage.mutate(id, p, c.task.tid, async (file) => {
                    check(!(await inspect(file)), 'Already exists')
                    c.signal.throwIfAborted()
                    if (a.directory === true) {
                        return fs.mkdir(file)
                    }
                    const value = bounded(a.content ?? '', policy)
                    await fs.writeFile(file, value, { flag: 'wx' })
                    return { revision: contentRevision(value) }
                }),
        ),
    ]
}
