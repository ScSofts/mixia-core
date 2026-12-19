import type { Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { check, string } from '../common.js'

/** Names the workspace document writable through the kernel revision protocol. */
export const knowledge = 'WORKSPACE.md'

/** Names the host-managed workspace settings protected during writes and merges. */
export const workspaceConfig = 'workspace-config.toml'

/** Validate portable path segments and permit the root marker only when explicitly requested. */
export function relativePath(value: unknown, root = false) {
    if (root && value === '.') {
        return '.'
    }
    const path = string(value)
    for (const part of path.split('/')) {
        check(
            part &&
                !/[ .]$|[\\:<>?"*|~]/.test(part) &&
                [...part].every((char) => char.charCodeAt(0) >= 32) &&
                !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)/i.test(part),
            'Use portable workspace-relative paths',
            'PATH',
        )
    }
    return path
}

/** Return metadata for an ordinary directory or single-link regular file and reject special entries. */
export async function inspect(path: string) {
    try {
        return validateEntry(await lstat(path))
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined
        }
        throw error
    }
}

/** Enforce the same entry types for workspace and private storage. */
export function validateEntry(stat: Stats | undefined) {
    if (stat) {
        check(
            stat.isDirectory() || (stat.isFile() && stat.nlink === 1),
            'Links and special files denied',
            'PATH',
        )
    }
    return stat
}

/** Validate the next path component and enforce exact casing on existing entries. */
async function descend(current: string, part: string) {
    const next = join(current, part)
    if (await inspect(next)) {
        check((await readdir(current)).includes(part), 'Use exact path casing', 'PATH')
    }
    return next
}

/** Resolve a relative path while checking every existing component for link escapes. */
export async function resolvePath(base: string, path: string) {
    check((await inspect(base))?.isDirectory(), 'Missing workspace')
    if (relativePath(path, true) === '.') {
        return base
    }
    let current = base
    for (const part of path.split('/')) {
        current = await descend(current, part)
    }
    return current
}

/** Identify a host configuration path independent of filesystem case rules. */
export function protectedSetting(path: string) {
    return path.split('/')[0]!.toLowerCase() === workspaceConfig
}
