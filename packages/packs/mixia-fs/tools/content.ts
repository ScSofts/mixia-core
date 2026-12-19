import { z } from 'zod'
import * as fs from 'node:fs/promises'
import {
    readPage,
    textReadFields,
    check,
    inspect,
    edit,
    bounded,
    contentRevision,
    textEditFields,
    viewDefaults,
    type Storage,
    type ViewPolicy,
} from 'mixia-core'
import { tool } from './definition.js'

/** Provide UTF-8 reads (full or chunked by offset), revision-checked edits and file creation. */
export function contentTools(storage: Storage, policy: ViewPolicy = viewDefaults) {
    return [
        tool(
            'read',
            'Read one UTF-8 page. The returned call_id references the full file for view-read, view-search and view-match. Pass offset=next for raw byte paging or include_revision for the full SHA-256.',
            textReadFields,
            (a, id, p) =>
                storage.read(id, p, (file) => readPage(file, a, policy, { workspace_id: id, path: p })),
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
