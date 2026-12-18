import * as fs from 'node:fs'
import { join } from 'node:path'
import { check, uuid } from '../common.js'
import { relativePath, knowledge, resolvePath, inspect, protectedSetting } from './paths.js'
import { validateTree } from './tree.js'
import type { Directory } from './directory.js'
import type { Locks } from '../lock/manager.js'

/** Copy a tree without replacing existing entries at the destination. */
export const copyTree = (from: string, to: string) =>
    fs.cpSync(from, to, { recursive: true, force: false, errorOnExist: true })

/** Bind transfer and recovery operations to workspace path and lock checks. */
export function createFiles({ file, internal, root }: Directory, locks: Locks) {
    /** Protect host settings and shared knowledge from ordinary tool writes. */
    function writablePathCheck(id: string, path: string) {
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
    function writable(id: string, path: string, owner: string) {
        const target = writablePathCheck(id, path)
        locks.writable(id, path, owner)
        return target
    }

    /** Reserve one ordinary path and keep its checked absolute location scoped to the mutation. */
    function mutate<T>(id: string, path: string, owner: string, run: (target: string) => T) {
        return locks.withWrites(owner, [{ workspace_id: id, path }], () => run(writable(id, path, owner)))
    }

    /** Prevent transfers and recovery from overwriting existing entries. */
    function vacant(target: string) {
        check(!inspect(target), 'Destination exists')
    }

    /** Copy or move a validated entry without decoding binary data. */
    function transfer(src: string, path: string, dest: string, target: string, owner: string, move: boolean) {
        relativePath(path)
        check(src !== dest || !target.startsWith(path + '/'), 'Recursive transfer')
        const source = { workspace_id: src, path }
        const destination = { workspace_id: dest, path: target }
        const scopes = move ? [source, destination] : [destination]
        return locks.withWrites(owner, scopes, () => {
            const from = move ? writable(src, path, owner) : file(src, path)
            const to = writable(dest, target, owner)
            vacant(to)
            validateTree(root(src), path)
            if (move) {
                return fs.renameSync(from, to)
            }
            copyTree(from, to)
        })
    }

    /** Move a writable entry into private recovery storage and return its key. */
    function recycle(id: string, path: string, owner: string) {
        return mutate(id, path, owner, (from) => {
            validateTree(root(id), path)
            const key = uuid()
            fs.renameSync(from, join(internal, id + '.' + key))
            return key
        })
    }

    /** Recover an entry from the same workspace without overwriting its destination. */
    function restore(id: string, key: string, path: string, owner: string) {
        check(/^[a-f0-9-]{36}$/.test(key), 'Invalid recovery key')
        return mutate(id, path, owner, (to) => {
            vacant(to)
            const entry = id + '.' + key
            validateTree(internal, entry)
            fs.renameSync(resolvePath(internal, entry), to)
        })
    }

    return { writablePathCheck, writable, mutate, transfer, recycle, restore }
}
