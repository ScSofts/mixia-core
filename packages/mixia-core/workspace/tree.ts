import { readdirSync } from 'node:fs'
import { check } from '../common.js'
import { inspect, resolvePath } from './paths.js'
import { revision } from './revisions.js'

type Visit = (path: string, file: string, directory: boolean) => void

/** Traverse descendants through validated paths and optionally inspect each entry. */
function visit(root: string, path: string, onEntry?: Visit) {
    const file = resolvePath(root, path)
    const stat = inspect(file)
    check(stat, 'Missing path ' + path)
    if (path !== '.') {
        onEntry?.(path, file, stat.isDirectory())
    }
    if (!stat.isDirectory()) {
        return
    }
    readdirSync(file).forEach((name) => visit(root, path === '.' ? name : path + '/' + name, onEntry))
}

/** Check every entry for forbidden filesystem objects without reading file contents. */
export function validateTree(root: string, path: string) {
    visit(root, path)
}

/** Produce a merge baseline of relative paths, directory markers and file revisions. */
export function walk(root: string, path = '.', tree = new Map<string, string>()) {
    visit(root, path, (key, file, dir) => tree.set(key, dir ? 'dir' : revision(file)))
    return tree
}
