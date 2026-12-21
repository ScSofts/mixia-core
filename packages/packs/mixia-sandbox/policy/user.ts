import { chown, lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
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

/** Recursively align one validated writable scope tree to `target` without following symlinks. */
async function alignTreeOwnership(path: string, target: NumericUser): Promise<void> {
    const info = await lstat(path)
    if (info.isSymbolicLink()) {
        return
    }
    if (info.uid !== target.uid || info.gid !== target.gid) {
        await chown(path, target.uid, target.gid)
    }
    if (!info.isDirectory()) {
        return
    }
    const entries = await readdir(path)
    await Promise.all(entries.map((name) => alignTreeOwnership(join(path, name), target)))
}

/**
 * When the daemon runs as POSIX root (`uid === 0`, e.g., inside `mixia-runtime` or WSL2 root),
 * align validated writable `lock_scopes` directories to the unprivileged container `uid:gid`
 * so sandboxed worker writes succeed without ever running containers as root.
 */
export async function ensureWritableScopeOwnership(
    scopes: readonly ResolvedScope[],
    resolvedUser: string,
    host: HostIdentity = process,
): Promise<void> {
    if (scopes.length === 0 || host.platform === 'win32' || host.getuid?.() !== 0) {
        return
    }
    const numeric = parseNumericUser(resolvedUser)
    if (!numeric) {
        return
    }
    await Promise.all(scopes.map((scope) => alignTreeOwnership(scope.hostPath, numeric)))
}
