import type { AgentRole } from './model.js'

/**
 * Identifies the runtime owner bound to one isolated execution container.
 * Workers bind one container per numbered worker slot; kernels bind one
 * read-only container keyed by their task identifier.
 */
export type ContainerOwnerKey =
    { readonly kind: 'worker'; readonly slot: number } | { readonly kind: 'kernel'; readonly tid: string }

/**
 * Supplies active slot and ownership context to tools executing inside a runtime.
 * Sandbox adapters use this to associate executions with their owning worker slot
 * or read-only kernel environment without coupling core to any container engine.
 */
export interface ExecutionContext {
    readonly owner: ContainerOwnerKey
    readonly role: AgentRole
    readonly slot?: number
    readonly assignment?: string
}

/**
 * Non-sensitive operational snapshot of one sandbox container attached to a live
 * kernel or worker process slot. Never carries prompts, credentials or command output.
 */
export interface SandboxContainerInfo {
    id: string
    toolchain: string
    state: 'running' | 'stopping' | 'quarantined'
    read_only: boolean
    quarantined: boolean
}

/** Explains why a worker slot is releasing its current assignment or process. */
export type SlotReleaseReason = 'idle' | 'reassigned' | 'retired' | 'failed' | 'cancelled'

/**
 * Host-injected lifecycle hooks that synchronize external execution environments
 * (such as Docker containers) with core worker slots, task stops and workspace merges.
 * Core stays completely independent of container APIs and invokes these hooks at
 * exact scheduling, cancellation and directory-replacement boundaries.
 */
export interface ExecutionLifecycleHooks {
    /** Reconcile or destroy a worker slot's container before the slot returns to idle or closes. */
    onSlotRelease?(slot: number, reason: SlotReleaseReason): Promise<void>
    /** Drain and tear down any environment owned by a stopping task before locks release. */
    onTaskStop?(tid: string, owner?: ContainerOwnerKey): Promise<void>
    /** Invalidate warm mounts targeting a workspace before a merge replaces its directory. */
    onWorkspaceReplace?(workspaceId: string): Promise<void>
    /** Report non-sensitive container metadata for live daemon process inventory snapshots. */
    describeOwner?(owner: ContainerOwnerKey): SandboxContainerInfo | null
    /** Tear down all remaining host-managed execution environments on runtime shutdown. */
    close?(): Promise<void>
}
