import { createJournals } from './journals.js'
import { restoreTurns } from '../context/history.js'
import { userMessage } from '../message/create.js'
import { z } from 'zod'
import { taskMetadataSchema, turnSchema, validate, workspaceId } from '../schema.js'
import * as fs from 'node:fs'
import { resolve } from 'node:path'
import { check } from '../common.js'
import { completed } from '../task/state.js'
import { atomic } from '../workspace/revisions.js'
import { resolvePath } from '../workspace/paths.js'
import type { Task, Message } from '../contracts.js'

/**
 * Represents a kernel checkpoint expanded with its private conversation.
 * Tasks describe the entire tree. Through counts compacted original records.
 */
export interface Snapshot {
    workspace: string
    history: Message[]
    through?: number
    tasks: Omit<Task, 'prompt' | 'context'>[]
}

/** Select checkpoint fields including the host-only error description. */
export const savedTask = taskMetadataSchema.extend({ error: z.string().optional() })
const snapshotSchema = z.strictObject({
    workspace: workspaceId,
    history: turnSchema.array(),
    tasks: savedTask.array().min(1),
})

// Host-only checkpoints. Never deserialize grants, locks or active operations.
const checkpointSchema = snapshotSchema
    .omit({ history: true })
    .extend({ version: z.literal(2), through: z.int().nonnegative().optional() })

/**
 * Manage versioned checkpoints and separately stored task journals.
 * Recovery supplies conversation data for a new tree without restoring previous
 * permissions, locks or in-flight operations.
 */
export function createArchive(directory: string, historyDirectory?: string) {
    const journals = createJournals(historyDirectory ?? resolvePath(resolve(directory), '.runtime/history'))
    const dir = resolvePath(resolve(directory), '.runtime/sessions')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

    /** Resolve a checkpoint filename inside the private sessions directory. */
    function path(id: string) {
        check(/^[a-f0-9-]{36}$/.test(id), 'Invalid session ID')
        return resolvePath(dir, id + '.json')
    }

    /** Validate the checkpoint and its root ID without loading separate journals. */
    function metadata(id: string) {
        const raw = JSON.parse(fs.readFileSync(path(id), 'utf8'))
        const stored = validate(z.union([checkpointSchema, snapshotSchema]), raw, 'checkpoint')
        check(stored.tasks[0]?.tid === id, 'Mismatched checkpoint')
        return stored
    }

    /** Pair saved tasks with legacy turns or the current kernel journal. */
    function load(id: string): Snapshot {
        const data = metadata(id)
        const history = 'history' in data ? restoreTurns(data.history) : journals.load(id)
        return {
            workspace: data.workspace,
            tasks: data.tasks,
            history,
            through: 'through' in data ? data.through : 0,
        }
    }

    /** Atomically save tree metadata and the compacted history boundary. */
    function checkpoint(data: Omit<Snapshot, 'history'>) {
        const root = data.tasks[0]
        check(root && !root.parent_tid, 'Missing kernel')
        atomic(
            path(root.tid),
            JSON.stringify({
                version: 2,
                through: data.through,
                workspace: data.workspace,
                tasks: data.tasks,
            }),
        )
    }

    /** Delete the session's journals before removing its recovery entry. */
    function remove(id: string) {
        const file = path(id)
        check(fs.existsSync(file), 'Unknown session', 'NOT_FOUND')
        journals.remove(id)
        fs.unlinkSync(file)
    }

    /** Return public checkpoint summaries in descending filename order. */
    function sessions() {
        return fs
            .readdirSync(dir)
            .filter((name) => /^[a-f0-9-]{36}\.json$/.test(name))
            .sort()
            .reverse()
            .map((name) => {
                const { tasks } = metadata(name.slice(0, -5))
                const { tid, workspace_id, created_at, status } = tasks[0]!
                return { tid, workspace_id, created_at, status }
            })
    }

    /** Add interrupted task IDs, previous outcomes and persisted views to the resumed conversation. */
    function recover(id: string) {
        const { workspace, history, tasks, through } = load(id)
        const unresolved = tasks.filter((t) => !completed(t.status))
        history.push(
            userMessage(
                JSON.stringify({
                    recovery:
                        'New task tree. Prior tasks are closed. Check files before repeating interrupted operations.',
                    interrupted: unresolved.map((t) => t.tid),
                    outcomes: tasks.map((t) => ({ tid: t.tid, deliverable: t.deliverable, error: t.error })),
                }),
                { type: 'runtime' },
            ),
        )
        return { workspace, history, through, views: journals.loadViews(id) }
    }
    return {
        checkpoint,
        load,
        metadata,
        sessions,
        recover,
        instructions: journals.instructions,
        journal: journals.journal,
        views: journals.views,
        remove,
    }
}
