import * as fs from 'node:fs/promises'
import { uuid } from '../common.js'
import { resolvePath } from './paths.js'
import { changing } from './revision-cache.js'

/** Promote the staged tree and restore the previous destination if promotion fails. */
async function swap(stage: string, destination: string) {
    const backup = stage + '.old'
    await fs.rename(destination, backup)
    try {
        await fs.rename(stage, destination)
    } catch (error) {
        await fs.rename(backup, destination)
        throw error
    }
    await fs.rm(backup, { recursive: true })
}

/** Prepare changes in isolation and replace the destination only after staging succeeds. */
export async function applyMerge(
    source: string,
    destination: string,
    from: Map<string, string>,
    to: Map<string, string>,
    changes: string[],
    signal?: AbortSignal,
) {
    if (!changes.length) {
        return
    }
    const stage = destination + '.' + uuid()

    /** Clear obsolete entries deepest first so parent directories can be removed safely. */
    async function remove(path: string) {
        if (!to.has(path)) {
            return
        }
        if (to.get(path) === 'dir' && from.get(path) !== 'dir') {
            return fs.rmdir(await resolvePath(stage, path))
        }
        if (!from.has(path) || from.get(path) === 'dir') {
            await fs.unlink(await resolvePath(stage, path))
        }
    }

    /** Create parents before copying their updated children into staging. */
    async function install(path: string) {
        if (!from.has(path)) {
            return
        }
        const target = await resolvePath(stage, path)
        if (from.get(path) === 'dir') {
            return fs.mkdir(target)
        }
        await fs.copyFile(await resolvePath(source, path), target)
    }
    const ordered = changes.toSorted((a, b) => a.length - b.length)
    try {
        await fs.cp(destination, stage, { recursive: true })
        for (const path of ordered.toReversed()) {
            await remove(path)
        }
        for (const path of ordered) {
            await install(path)
        }
        signal?.throwIfAborted()
        await changing([destination], () => swap(stage, destination))
    } finally {
        await fs.rm(stage, { force: true, recursive: true })
    }
}
