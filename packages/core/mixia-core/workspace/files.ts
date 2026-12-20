import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { check, uuid } from '../common.js'
import { relativePath, knowledge, resolvePath, inspect, protectedSetting } from './paths.js'
import { validateTree } from './tree.js'
import { changing } from './revision-cache.js'
import type { Directory } from './directory.js'
import type { Locks } from '../lock/manager.js'

/** Copy a tree without replacing existing entries at the destination. */
export const copyTree = (from: string, to: string) =>
    fs.cp(from, to, { recursive: true, force: false, errorOnExist: true })

/** Bind transfer and recovery operations to workspace path and lock checks. */
export function createFiles({ file, internal, root }: Directory, locks: Locks) {
    /** Protect host settings and shared knowledge from ordinary tool writes. */
    async function writablePathCheck(id: string, path: string) {
        relativePath(path)
        const first = path.split('/')[0]!.toLowerCase()
        check(
            first !== knowledge.toLowerCase() && !protectedSetting(path),
            'Protected workspace file',
            'DENIED',
        )
        return file(id, path)
    }

    /** Resolve an ordinary write target only for the holder of a covering lock. */
    async function writable(id: string, path: string, owner: string) {
        const target = await writablePathCheck(id, path)
        locks.writable(id, path, owner)
        return target
    }

    /** Reserve one ordinary path and keep its checked absolute location scoped to the mutation. */
    function mutate<T>(id: string, path: string, owner: string, run: (target: string) => T) {
        return locks.withWrites(owner, [{ workspace_id: id, path }], async () => {
            const target = await writable(id, path, owner)
            return changing([target], () => run(target))
        })
    }

    /** Prevent transfers and recovery from overwriting existing entries. */
    async function vacant(target: string) {
        check(!(await inspect(target)), 'Destination exists')
    }

    /** Copy or move a validated entry without decoding binary data. */
    async function transfer(
        src: string,
        path: string,
        dest: string,
        target: string,
        owner: string,
        move: boolean,
        signal?: AbortSignal,
    ) {
        relativePath(path)
        check(src !== dest || !target.startsWith(path + '/'), 'Recursive transfer')
        const source = { workspace_id: src, path }
        const destination = { workspace_id: dest, path: target }
        const scopes = move ? [source, destination] : [destination]
        return locks.reading(src, () =>
            locks.withWrites(owner, scopes, async () => {
                const from = move ? await writable(src, path, owner) : await file(src, path)
                const to = await writable(dest, target, owner)
                await vacant(to)
                await validateTree(await root(src), path)
                signal?.throwIfAborted()
                if (move) {
                    return changing([from, to], () => fs.rename(from, to))
                }
                await changing([to], () => copyTree(from, to))
            }),
        )
    }

    /** Move a writable entry into private recovery storage and return its key. */
    function recycle(id: string, path: string, owner: string, signal?: AbortSignal) {
        return mutate(id, path, owner, async (from) => {
            await validateTree(await root(id), path)
            signal?.throwIfAborted()
            const key = uuid()
            await fs.rename(from, join(internal, id + '.' + key))
            return key
        })
    }

    /** Recover an entry from the same workspace without overwriting its destination. */
    async function restore(id: string, key: string, path: string, owner: string) {
        check(/^[a-f0-9-]{36}$/.test(key), 'Invalid recovery key')
        return mutate(id, path, owner, async (to) => {
            await vacant(to)
            const entry = id + '.' + key
            await validateTree(internal, entry)
            await fs.rename(await resolvePath(internal, entry), to)
        })
    }

    /** Keep the selected workspace tree stable while an authorized reader uses the checked path. */
    function read<T>(id: string, path: string, run: (file: string) => T) {
        return locks.reading(id, async () => run(await file(id, path)))
    }

    return { read, writablePathCheck, writable, mutate, transfer, recycle, restore }
}
