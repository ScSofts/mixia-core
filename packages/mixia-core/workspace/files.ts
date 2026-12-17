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

    /** Authorize a destination path and verify that no other task holds a conflicting lock. */
    function writable(id: string, path: string, owner: string) {
        const target = writablePathCheck(id, path)
        locks.writable(id, path, owner)
        return target
    }

    /** Require a writable, unoccupied path for a transfer or restoration. */
    function destination(id: string, path: string, owner: string) {
        const to = writable(id, path, owner)
        check(!inspect(to), 'Destination exists')
        return to
    }

    /** Copy or move a validated entry without decoding binary data. */
    function transfer(src: string, path: string, dest: string, target: string, owner: string, move: boolean) {
        relativePath(path)
        const from = move ? writable(src, path, owner) : file(src, path)
        const to = destination(dest, target, owner)
        check(src !== dest || !target.startsWith(path + '/'), 'Recursive transfer')
        validateTree(root(src), path)
        if (move) {
            fs.renameSync(from, to)
        } else {
            copyTree(from, to)
        }
    }

    /** Move a writable entry into private recovery storage and return its key. */
    function recycle(id: string, path: string, owner: string) {
        const from = writable(id, path, owner)
        validateTree(root(id), path)
        const key = uuid()
        fs.renameSync(from, join(internal, id + '.' + key))
        return key
    }

    /** Recover an entry from the same workspace without overwriting its destination. */
    function restore(id: string, key: string, path: string, owner: string) {
        check(/^[a-f0-9-]{36}$/.test(key), 'Invalid recovery key')
        const to = destination(id, path, owner)
        const entry = id + '.' + key
        validateTree(internal, entry)
        fs.renameSync(resolvePath(internal, entry), to)
    }

    return { writablePathCheck, writable, transfer, recycle, restore }
}
