import * as fs from 'node:fs'
import { uuid } from '../common.js'
import { resolvePath } from './paths.js'

/** Promote the staged tree and restore the previous destination if promotion fails. */
function swap(stage: string, destination: string) {
    const backup = stage + '.old'
    fs.renameSync(destination, backup)
    try {
        fs.renameSync(stage, destination)
    } catch (error) {
        fs.renameSync(backup, destination)
        throw error
    }
    fs.rmSync(backup, { recursive: true })
}

/** Prepare changes in isolation and replace the destination only after staging succeeds. */
export function applyMerge(
    source: string,
    destination: string,
    from: Map<string, string>,
    to: Map<string, string>,
    changes: string[],
) {
    if (!changes.length) {
        return
    }
    const stage = destination + '.' + uuid()

    /** Clear obsolete entries deepest first so parent directories can be removed safely. */
    function remove(path: string) {
        if (!to.has(path)) {
            return
        }
        if (to.get(path) === 'dir' && from.get(path) !== 'dir') {
            return fs.rmdirSync(resolvePath(stage, path))
        }
        if (!from.has(path) || from.get(path) === 'dir') {
            fs.unlinkSync(resolvePath(stage, path))
        }
    }

    /** Create parents before copying their updated children into staging. */
    function install(path: string) {
        if (!from.has(path)) {
            return
        }
        const target = resolvePath(stage, path)
        if (from.get(path) === 'dir') {
            return fs.mkdirSync(target)
        }
        fs.copyFileSync(resolvePath(source, path), target)
    }
    const ordered = changes.toSorted((a, b) => a.length - b.length)
    try {
        fs.cpSync(destination, stage, { recursive: true })
        ordered.toReversed().forEach(remove)
        ordered.forEach(install)
        swap(stage, destination)
    } finally {
        fs.rmSync(stage, { force: true, recursive: true })
    }
}
