import {
    check,
    inspect,
    knowledge,
    relativePath,
    resolvePath,
    workspaceConfig,
    type AgentRole,
    type Storage,
} from 'mixia-core'

/** Workspace-root entry names that must never be mounted writable inside a sandbox container. */
export const PROTECTED_SANDBOX_ENTRIES = new Set([
    knowledge.toLowerCase(),
    workspaceConfig.toLowerCase(),
    '.runtime',
])

/** Validated writable workspace directory bound to one host path and container mount target. */
export interface ResolvedScope {
    readonly scope: string
    readonly hostPath: string
    readonly containerPath: string
}

/** Check whether a workspace-relative path targets or sits under a protected root entry. */
export function isProtectedSandboxPath(path: string): boolean {
    const first = path.split('/')[0]?.toLowerCase() ?? ''
    return PROTECTED_SANDBOX_ENTRIES.has(first)
}

/** Normalize a path for segment-based overlap comparison on the active host platform. */
function canonicalKey(path: string): string {
    return process.platform === 'linux' ? path : path.normalize().toUpperCase()
}

/** Determine whether parentPath covers childPath by complete path segments. */
export function scopeCovers(parentPath: string, childPath: string): boolean {
    const parent = canonicalKey(parentPath)
    const child = canonicalKey(childPath)
    return child === parent || child.startsWith(parent + '/')
}

/** Remove duplicate or nested scopes so Docker bind mounts never overlap one another. */
export function collapseScopes(scopes: readonly ResolvedScope[]): ResolvedScope[] {
    return [...scopes]
        .sort((a, b) => a.scope.localeCompare(b.scope))
        .reduce<ResolvedScope[]>((kept, candidate) => {
            const covered = kept.some((existing) => scopeCovers(existing.scope, candidate.scope))
            return covered ? kept : [...kept, candidate]
        }, [])
}

/** Validate one raw writable scope path and confirm it resolves to an existing directory. */
async function validateOneScope(workspaceRoot: string, raw: string): Promise<ResolvedScope> {
    check(raw !== '.', 'Root workspace cannot be mounted writable; specify subdirectories', 'PATH')
    const scope = relativePath(raw, false)
    check(!isProtectedSandboxPath(scope), 'Protected workspace file cannot be mounted writable', 'DENIED')
    const hostPath = await resolvePath(workspaceRoot, scope)
    const stat = await inspect(hostPath)
    check(stat?.isDirectory(), 'Writable lock_scope must be an existing directory: ' + scope, 'PATH')
    return { scope, hostPath, containerPath: '/workspace/' + scope }
}

/**
 * Validate requested writable lock_scopes for a sandbox command.
 * Kernels are strictly limited to read-only workspace access even when holding delegable write grants.
 * Protected files (WORKSPACE.md, workspace-config.toml, .runtime) and root '.' are always rejected.
 */
export async function validateLockScopes(
    storage: Storage,
    workspaceId: string,
    rawScopes: readonly string[],
    role: AgentRole,
): Promise<{ workspaceRoot: string; scopes: ResolvedScope[] }> {
    check(workspaceId !== 'global', 'Global workspace cannot be mounted in sandbox', 'DENIED')
    check(
        role !== 'kernel' || rawScopes.length === 0,
        'Kernel sandbox execution is read-only; delegate writable work to a worker',
        'DENIED',
    )
    const workspaceRoot = await storage.root(workspaceId)
    const resolved: ResolvedScope[] = []
    for (const raw of rawScopes) {
        resolved.push(await validateOneScope(workspaceRoot, raw))
    }
    return { workspaceRoot, scopes: collapseScopes(resolved) }
}

/** Validate an optional workspace-relative working directory and return its POSIX container path. */
export async function validateContainerCwd(workspaceRoot: string, cwd?: string): Promise<string> {
    if (!cwd || cwd === '.') {
        return '/workspace'
    }
    const normalized = relativePath(cwd, false)
    check(!isProtectedSandboxPath(normalized), 'Protected workspace path cannot be used as cwd', 'DENIED')
    const hostPath = await resolvePath(workspaceRoot, normalized)
    const stat = await inspect(hostPath)
    check(stat?.isDirectory(), 'Working directory does not exist: ' + normalized, 'PATH')
    return '/workspace/' + normalized
}

/** Validate a workspace-relative script file path and return its POSIX container path. */
export async function validateWorkspaceScript(workspaceRoot: string, file: string): Promise<string> {
    const normalized = relativePath(file, false)
    check(
        !isProtectedSandboxPath(normalized),
        'Protected workspace file cannot be executed directly',
        'DENIED',
    )
    const hostPath = await resolvePath(workspaceRoot, normalized)
    const stat = await inspect(hostPath)
    check(stat?.isFile(), 'Script file does not exist: ' + normalized, 'NOT_FOUND')
    return '/workspace/' + normalized
}
