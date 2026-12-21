import { z } from 'zod'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { check, uuid } from '../common.js'
import { nonempty, validate } from '../schema.js'
import type { Publish } from '../event/stream.js'
import type { Locks } from '../lock/manager.js'
import type { Directory } from './directory.js'
import { copyTree } from './files.js'
import { atomic } from './revisions.js'
import { inspect, resolvePath } from './paths.js'
import { walk } from './tree.js'
import { planMerge, type Review } from './merge.js'
import { applyMerge } from './staging.js'
const treeSchema = z.array(z.tuple([nonempty, nonempty]))

/** Bind fork ancestry and merge checkpoints to a workspace registry. */
export function createForks(
    { location, ancestors, save, root, internal }: Directory,
    locks: Locks,
    publish: Publish,
    onBeforeReplace?: (workspaceId: string) => Promise<void>,
) {
    /** Snapshot the origin and record a shared baseline for both branches. */
    async function fork(source: string, id: string, signal?: AbortSignal) {
        check(source !== 'global' && id !== 'global', 'Global cannot be forked')
        const dest = await location(id)
        check(!(await inspect(dest)), 'Workspace already exists')
        const snapshot = uuid()
        const origin = await root(source)
        const tree = await walk(origin)
        signal?.throwIfAborted()
        await copyTree(origin, dest)
        await atomic(join(internal, snapshot), JSON.stringify([...tree]))
        const history = [...ancestors.get(source)!, snapshot]
        ancestors.set(source, history)
        ancestors.set(id, history)
        await save()
        publish({ type: 'workspace_forked', workspace_id: id, target: source })
        return id
    }

    /** Compare against the latest shared baseline, check locks and apply only a conflict-free plan. */
    async function merge(source: string, id: string, owner: string, review?: Review, signal?: AbortSignal) {
        return locks.snapshot([source, id], async (reserve) => {
            const common = ancestors.get(source)?.findLast((key) => ancestors.get(id)?.includes(key) === true)
            check(common && source !== id, 'Related workspaces required')
            // Record only the source tree. Destination-only changes must stay independent.
            const cursor = await resolvePath(internal, 'merge.' + source + '.' + id)
            const baseline = (await inspect(cursor)) ? cursor : await resolvePath(internal, common)
            const snapshot = new Map(
                validate(treeSchema, JSON.parse(await fs.readFile(baseline, 'utf8')), 'workspace baseline'),
            )
            const origin = await root(source),
                destination = await root(id)
            const from = await walk(origin),
                to = await walk(destination)
            const report = planMerge(from, to, snapshot, review)
            const scopes = report.changes.map((path) => ({ workspace_id: id, path }))
            signal?.throwIfAborted()
            await reserve(owner, scopes, async () => {
                if (report.changes.length) {
                    await onBeforeReplace?.(id)
                }
                await applyMerge(origin, destination, from, to, report.changes, signal)
            })
            if (!report.conflicts.length) {
                await atomic(cursor, JSON.stringify([...from]))
            }
            publish({
                type: report.conflicts.length ? 'workspace_conflict' : 'workspace_merged',
                workspace_id: id,
                target: source,
            })
            return report
        })
    }

    return {
        /** Exclude mutations while copying a baseline and its working tree. */
        fork: (source: string, id: string, signal?: AbortSignal) =>
            locks.snapshot([source, id], () => fork(source, id, signal)),
        merge,
    }
}
