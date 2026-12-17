import * as fs from 'node:fs'
import { z } from 'zod'
import { createStream, jsonLines } from 'mixia-history'
import { createViewJournal } from '../context/view/journal.js'
import { messageSchema } from '../schema/message/index.js'
import { resolvePath, inspect } from '../workspace/paths.js'
import { check, uuid } from '../common.js'
import { validate } from '../schema/values.js'

/** Reject arbitrary filenames where a history UUID is required. */
const id = (input: string) => validate(z.uuid(), input, 'history ID')

/** Organize message and instruction streams under private kernel directories. */
export function createJournals(base: string) {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 })

    /** Resolve the directory for a validated kernel ID. */
    const folder = (kernel: string) => resolvePath(base, id(kernel))

    /** Create a store that checks its path before each file operation. */
    function journal(kernel: string, task: string, kind: 'messages' | 'instructions' = 'messages') {
        const root = folder(kernel)
        fs.mkdirSync(root, { recursive: true, mode: 0o700 })
        const file = id(task) + '.' + kind + '.jsonl'
        return jsonLines(() => resolvePath(folder(kernel), file))
    }

    /** Recover only the root conversation when resuming a kernel. */
    function load(kernel: string) {
        const messages = createStream(kernel, messageSchema, journal(kernel, kernel)).all()
        check(messages.length, 'Missing kernel history', 'NOT_FOUND')
        return messages
    }

    /** Open a private random-access JSON Lines journal for one task's tool-result views. */
    function views(kernel: string, task: string) {
        const root = folder(kernel)
        fs.mkdirSync(root, { recursive: true, mode: 0o700 })
        const file = id(task) + '.views.jsonl'
        return createViewJournal(() => resolvePath(folder(kernel), file))
    }

    /** Load persisted kernel view records when resuming a saved session. */
    function loadViews(kernel: string) {
        return views(kernel, kernel)
            .loadAll()
            .map((entry) => entry.record)
    }

    /** Validate all filenames before deleting one inactive session's journals. */
    function remove(kernel: string) {
        const root = folder(kernel)
        if (!inspect(root)) {
            return
        }
        const names = fs.readdirSync(root)
        const files = names.map((name) => {
            check(
                /^[a-f0-9-]{36}\.(messages|instructions|views)\.jsonl$/.test(name),
                'Unexpected history file',
            )
            return resolvePath(root, name)
        })
        files.forEach((file) => fs.unlinkSync(file))
        fs.rmdirSync(root)
    }

    /** Create a writer for one task's changing system header. */
    function instructions(kernel: string, task: string) {
        const stream = createStream(task, z.string(), journal(kernel, task, 'instructions'))
        let previous: string | undefined

        /** Append an instruction snapshot only when the serialized header changes. */
        return function saveInstructions(value: string) {
            if (previous === value) {
                return
            }
            stream.append({ id: uuid(), type: 'system', data: value })
            previous = value
        }
    }
    return { journal, load, views, loadViews, remove, instructions }
}
