import * as fs from 'node:fs'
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
export function inspect(path: string) {
    const stat = fs.lstatSync(path, { throwIfNoEntry: false })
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
function descend(current: string, part: string) {
    const next = join(current, part)
    if (inspect(next)) {
        check(fs.readdirSync(current).includes(part), 'Use exact path casing', 'PATH')
    }
    return next
}

/** Resolve a relative path while checking every existing component for link escapes. */
export function resolvePath(base: string, path: string) {
    check(inspect(base)?.isDirectory(), 'Missing workspace')
    return relativePath(path, true) === '.' ? base : path.split('/').reduce(descend, base)
}

/** Identify a host configuration path independent of filesystem case rules. */
export function protectedSetting(path: string) {
    return path.split('/')[0]!.toLowerCase() === workspaceConfig
}
