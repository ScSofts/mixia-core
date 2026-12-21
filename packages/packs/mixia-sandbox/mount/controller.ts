import { join, posix, relative, resolve } from 'node:path'
import type { ResolvedScope } from '../policy/scopes.js'

/** Host-side shared read-only staging mount bound into one container with rslave propagation. */
export interface PreparedStage {
    readonly hostStagePath: string
    readonly mountSourcePath: string
    readonly propagation: 'rslave'
}

/**
 * Coordinates live Linux host bind-mount propagation (`rslave`) so worker containers
 * can toggle RO/RW lock scopes in place without stopping or recreating the container.
 */
export interface MountController {
    readonly mode: 'rslave'
    /** Create and mount a per-owner shared read-only staging mount for workspaceRoot. */
    prepareStage(ownerKey: string, workspaceRoot: string): Promise<PreparedStage>
    /** Reconcile writable submounts in place (unmount removed scopes, bind-mount added scopes). */
    syncScopes(
        stage: PreparedStage,
        current: readonly ResolvedScope[],
        next: readonly ResolvedScope[],
    ): Promise<void>
    /** Revoke all writable submounts on a stage, leaving the container in read-only mode. */
    clearScopes(stage: PreparedStage, current: readonly ResolvedScope[]): Promise<void>
    /** Unmount all remaining scopes and the base staging mount after container removal. */
    teardownStage(stage: PreparedStage, current: readonly ResolvedScope[]): Promise<void>
    /** Unmount and remove any orphaned staging mounts left under dataDir after a crash. */
    reconcileHome(dataDir: string): Promise<number>
}

/** Return the private root directory holding per-owner rslave staging mounts for one Mixia home. */
export function stageRootDir(dataDir: string): string {
    return join(resolve(dataDir), '.sandbox-mounts')
}

/** Return a deterministic filesystem-safe staging directory path for one container owner key. */
export function stageDirForOwner(dataDir: string, ownerKey: string): string {
    const safeOwner = ownerKey.replace(/[^A-Za-z0-9_.-]/g, '_')
    return join(stageRootDir(dataDir), safeOwner)
}

/**
 * Translate a container-local path under dataDir into the Docker host path when
 * mixia-daemon runs inside a container with a distinct host_data_dir mount path.
 */
export function mapHostPath(localPath: string, dataDir: string, hostDataDir?: string): string {
    if (!hostDataDir) {
        return localPath
    }
    const base = resolve(dataDir)
    const target = resolve(localPath)
    const rel = relative(base, target)
    if (rel === '') {
        return hostDataDir
    }
    if (rel.startsWith('..')) {
        return localPath
    }
    const posixRel = rel.split('\\').join('/')
    return posix.join(hostDataDir.replaceAll('\\', '/'), posixRel)
}
