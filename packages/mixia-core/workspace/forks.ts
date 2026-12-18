import { z } from 'zod'
import * as fs from 'node:fs'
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
) {
    /** Snapshot the origin and record a shared baseline for both branches. */
    function fork(source: string, id: string) {
        check(source !== 'global' && id !== 'global', 'Global cannot be forked')
        const dest = location(id)
        check(!inspect(dest), 'Workspace already exists')
        const snapshot = uuid()
        const origin = root(source)
        const tree = walk(origin)
        copyTree(origin, dest)
        atomic(join(internal, snapshot), JSON.stringify([...tree]))
        const history = [...ancestors.get(source)!, snapshot]
        ancestors.set(source, history)
        ancestors.set(id, history)
        save()
        publish({ type: 'workspace_forked', workspace_id: id, target: source })
        return id
    }

    /** Compare against the latest shared baseline, check locks and apply only a conflict-free plan. */
    function merge(source: string, id: string, owner: string, review?: Review) {
        const common = ancestors.get(source)?.findLast((key) => ancestors.get(id)?.includes(key) === true)
        check(common && source !== id, 'Related workspaces required')
        // Record only the source tree. Destination-only changes must stay independent.
        const cursor = resolvePath(internal, 'merge.' + source + '.' + id)
        const baseline = fs.existsSync(cursor) ? cursor : resolvePath(internal, common)
        const snapshot = new Map(
            validate(treeSchema, JSON.parse(fs.readFileSync(baseline, 'utf8')), 'workspace baseline'),
        )
        const origin = root(source),
            destination = root(id)
        const from = walk(origin),
            to = walk(destination)
        const report = planMerge(from, to, snapshot, review)
        const scopes = report.changes.map((path) => ({ workspace_id: id, path }))
        locks.withWrites(owner, scopes, () => applyMerge(origin, destination, from, to, report.changes))
        if (!report.conflicts.length) {
            atomic(cursor, JSON.stringify([...from]))
        }
        publish({
            type: report.conflicts.length ? 'workspace_conflict' : 'workspace_merged',
            workspace_id: id,
            target: source,
        })
        return report
    }

    return { fork, merge }
}
