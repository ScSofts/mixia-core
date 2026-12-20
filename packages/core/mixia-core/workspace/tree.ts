import { readdir } from 'node:fs/promises'
import { check } from '../common.js'
import { inspect, resolvePath } from './paths.js'
import { revision } from './revisions.js'

type Visit = (path: string, file: string, directory: boolean) => Promise<void>

/** Traverse descendants through validated paths and optionally inspect each entry. */
async function visit(root: string, path: string, onEntry?: Visit): Promise<void> {
    const file = await resolvePath(root, path)
    const stat = await inspect(file)
    check(stat, 'Missing path ' + path)
    if (path !== '.') {
        await onEntry?.(path, file, stat.isDirectory())
    }
    if (!stat.isDirectory()) {
        return
    }
    for (const name of await readdir(file)) {
        await visit(root, path === '.' ? name : path + '/' + name, onEntry)
    }
}

/** Check every entry for forbidden filesystem objects without reading file contents. */
export function validateTree(root: string, path: string) {
    return visit(root, path)
}

/** Produce a merge baseline of relative paths, directory markers and file revisions. */
export async function walk(root: string, path = '.', tree = new Map<string, string>()) {
    await visit(root, path, async (key, file, dir) => {
        tree.set(key, dir ? 'dir' : await revision(file))
    })
    return tree
}
