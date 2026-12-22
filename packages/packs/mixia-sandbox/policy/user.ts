import { constants, lstat, open, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { check } from 'mixia-core'
import type { ResolvedScope } from './scopes.js'

/** Fallback unprivileged container uid:gid used on Windows or when the host process runs as root. */
export const DEFAULT_UNPRIVILEGED_USER = '65532:65532'

/** Host process identity probe injected for deterministic testing of user resolution. */
export interface HostIdentity {
    readonly platform?: NodeJS.Platform
    readonly getuid?: () => number
    readonly getgid?: () => number
}

/** Parsed numeric POSIX user and group identifiers for ownership alignment. */
export interface NumericUser {
    readonly uid: number
    readonly gid: number
}

interface OwnershipTarget {
    readonly path: string
    readonly uid: number
    readonly gid: number
}

/** Parse a numeric `uid:gid` string (e.g. `65532:65532`), returning undefined for named or invalid specs. */
export function parseNumericUser(spec: string): NumericUser | undefined {
    const match = /^(\d+):(\d+)$/.exec(spec.trim())
    if (!match) {
        return undefined
    }
    const uid = Number.parseInt(match[1]!, 10)
    const gid = Number.parseInt(match[2]!, 10)
    if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid <= 0 || gid <= 0) {
        return undefined
    }
    return { uid, gid }
}

/**
 * Resolve `[sandbox].user` into a concrete unprivileged Docker `--user` value.
 * In `"auto"` mode, reuses a non-root POSIX host's own `uid:gid` so container writes match
 * host workspace ownership out of the box; falls back to `65532:65532` on root or Windows.
 */
export function resolveContainerUser(configured: string, host: HostIdentity = process): string {
    const trimmed = configured.trim()
    if (trimmed !== 'auto') {
        return trimmed
    }
    if (host.platform === 'win32' || !host.getuid || !host.getgid) {
        return DEFAULT_UNPRIVILEGED_USER
    }
    const uid = host.getuid()
    const gid = host.getgid()
    if (uid > 0 && gid > 0) {
        return `${uid}:${gid}`
    }
    return DEFAULT_UNPRIVILEGED_USER
}

/**
 * Recursively validate one writable scope tree before any ownership mutation.
 * Skips symlinks and rejects any hard-linked regular file (`nlink > 1`) so an in-scope link
 * can never re-own or expose an inode outside the authorized scope.
 */
async function collectScopeTargets(path: string): Promise<OwnershipTarget[]> {
    const info = await lstat(path)
    if (info.isSymbolicLink()) {
        return []
    }
    if (info.isFile()) {
        check(
            info.nlink <= 1,
            'Hard-linked file is not permitted inside writable lock_scope: ' + path,
            'DENIED',
        )
        return [{ path, uid: info.uid, gid: info.gid }]
    }
    if (!info.isDirectory()) {
        return []
    }
    const entries = await readdir(path)
    const children = await Promise.all(entries.map((name) => collectScopeTargets(join(path, name))))
    return [{ path, uid: info.uid, gid: info.gid }, ...children.flat()]
}

/** Update ownership on one open file descriptor after verifying `O_NOFOLLOW` and `nlink <= 1`. */
async function chownNoFollow(target: OwnershipTarget, numeric: NumericUser): Promise<void> {
    if (target.uid === numeric.uid && target.gid === numeric.gid) {
        return
    }
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
    const handle = await open(target.path, flags)
    try {
        const info = await handle.stat()
        check(
            !info.isFile() || info.nlink <= 1,
            'Hard-linked file is not permitted inside writable lock_scope: ' + target.path,
            'DENIED',
        )
        await handle.chown(numeric.uid, numeric.gid)
    } finally {
        await handle.close()
    }
}

/**
 * Validate all writable `lock_scopes` against hard-linked files before any mutation, and when
 * running as POSIX root (`uid === 0`), align scope ownership to the unprivileged container `uid:gid`
 * using `O_NOFOLLOW` descriptor-based `fchown` so containers never run as root or touch external inodes.
 */
export async function ensureWritableScopeOwnership(
    scopes: readonly ResolvedScope[],
    resolvedUser: string,
    host: HostIdentity = process,
): Promise<void> {
    if (scopes.length === 0) {
        return
    }
    const groups = await Promise.all(scopes.map((scope) => collectScopeTargets(scope.hostPath)))
    const targets = groups.flat()
    if (host.platform === 'win32' || host.getuid?.() !== 0) {
        return
    }
    const numeric = parseNumericUser(resolvedUser)
    if (!numeric) {
        return
    }
    await Promise.all(targets.map((target) => chownNoFollow(target, numeric)))
}
