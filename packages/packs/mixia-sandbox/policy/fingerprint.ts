import { createHash } from 'node:crypto'
import type { ContainerOwnerKey } from 'mixia-core'
import type { ToolchainName, ToolchainPolicy } from '../config/schema.js'
import type { ResolvedScope } from './scopes.js'
import { resolveContainerUser } from './user.js'

/** Network mode enforced on one sandbox container. */
export type SandboxNetworkMode = 'none' | 'bridge'

/** Complete specification determining container creation and reuse compatibility. */
export interface ContainerSpec {
    readonly owner: ContainerOwnerKey
    readonly ownerKey: string
    readonly assignment: string
    readonly workspaceId: string
    readonly workspaceRoot: string
    readonly globalRoot?: string
    readonly workspaceEpoch: number
    readonly toolchain: ToolchainName
    readonly image: string
    readonly user: string
    readonly network: SandboxNetworkMode
    readonly memoryMb: number
    readonly cpus: number
    readonly pidsLimit: number
    readonly tmpfsMb: number
    readonly scopes: readonly ResolvedScope[]
}

/** Convert a typed worker-slot or kernel owner key into a stable label-safe string. */
export function formatOwnerKey(owner: ContainerOwnerKey): string {
    return owner.kind === 'worker' ? `worker:${owner.slot}` : `kernel:${owner.tid}`
}

/** Hash a resolved Mixia data directory so multiple homes never collide in Docker labels. */
export function hashHomeDirectory(dataDir: string): string {
    return createHash('sha256').update(dataDir).digest('hex').slice(0, 16)
}

/** Build a ContainerSpec from validated runtime policy, ownership and resolved scopes. */
export function buildContainerSpec(input: {
    owner: ContainerOwnerKey
    assignment: string
    workspaceId: string
    workspaceRoot: string
    globalRoot?: string
    workspaceEpoch: number
    toolchain: ToolchainName
    policy: ToolchainPolicy
    user: string
    network: SandboxNetworkMode
    scopes: readonly ResolvedScope[]
}): ContainerSpec {
    return {
        owner: input.owner,
        ownerKey: formatOwnerKey(input.owner),
        assignment: input.assignment,
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
        ...(input.globalRoot !== undefined ? { globalRoot: input.globalRoot } : {}),
        workspaceEpoch: input.workspaceEpoch,
        toolchain: input.toolchain,
        image: input.policy.image,
        user: resolveContainerUser(input.user),
        network: input.network,
        memoryMb: input.policy.memory_mb,
        cpus: input.policy.cpus,
        pidsLimit: input.policy.pids_limit,
        tmpfsMb: input.policy.tmpfs_mb,
        scopes: input.scopes,
    }
}

/**
 * Compute a deterministic base compatibility digest excluding writable lock scopes.
 * Used by Linux rslave live mounts to reuse a container across RO/RW scope changes
 * while still forcing recreation on owner, assignment, workspace, epoch, toolchain,
 * image, user, network or resource-cap changes.
 */
export function fingerprintContainerBase(spec: ContainerSpec): string {
    const payload = JSON.stringify({
        ownerKey: spec.ownerKey,
        assignment: spec.assignment,
        workspaceId: spec.workspaceId,
        workspaceRoot: spec.workspaceRoot,
        globalRoot: spec.globalRoot ?? null,
        workspaceEpoch: spec.workspaceEpoch,
        toolchain: spec.toolchain,
        image: spec.image,
        user: spec.user,
        network: spec.network,
        memoryMb: spec.memoryMb,
        cpus: spec.cpus,
        pidsLimit: spec.pidsLimit,
        tmpfsMb: spec.tmpfsMb,
    })
    return createHash('sha256').update(payload).digest('hex')
}

/** Combine a base container digest with canonical scope names into a full compatibility digest. */
export function fingerprintWithScopes(baseFingerprint: string, scopes: readonly string[]): string {
    return createHash('sha256').update(JSON.stringify({ baseFingerprint, scopes })).digest('hex')
}

/**
 * Compute a deterministic compatibility digest for container reuse checks.
 * Any change to ownership, assignment, workspace, mount epoch, toolchain, image,
 * network policy, resource caps or writable scopes produces a distinct fingerprint.
 */
export function fingerprintContainer(spec: ContainerSpec): string {
    return fingerprintWithScopes(
        fingerprintContainerBase(spec),
        spec.scopes.map((item) => item.scope),
    )
}
