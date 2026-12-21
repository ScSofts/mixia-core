import { uuid } from 'mixia-core'
import { scopeCovers } from '../policy/scopes.js'

/**
 * Records a container whose teardown failed or timed out, locking its owner key
 * and overlapping workspace write scopes until daemon reconciliation confirms removal.
 */
export interface QuarantineEntry {
    readonly id: string
    readonly owner_key: string
    readonly container_id: string
    readonly workspace_id: string
    readonly scopes: readonly string[]
    readonly since: number
    readonly reason: string
}

/** Input fields required to record a new quarantine entry. */
export interface QuarantineRecordInput {
    readonly ownerKey: string
    readonly containerId: string
    readonly workspaceId: string
    readonly scopes: readonly string[]
    readonly reason: string
}

/** Check whether two workspace write-scope sets overlap by path segment. */
function scopesOverlap(held: readonly string[], requested: readonly string[]): boolean {
    if (held.length === 0 || requested.length === 0) {
        return false
    }
    return held.some((existing) =>
        requested.some((candidate) => scopeCovers(existing, candidate) || scopeCovers(candidate, existing)),
    )
}

/**
 * Maintain an in-memory quarantine ledger blocking reuse of uncertain worker slots
 * and overlapping write scopes until reconciliation confirms container removal.
 */
export function createQuarantineLedger(onAdd?: (entry: QuarantineEntry) => void) {
    const entries = new Map<string, QuarantineEntry>()

    /** Record one failed container cleanup and notify host observers immediately. */
    function add(input: QuarantineRecordInput): QuarantineEntry {
        const entry: QuarantineEntry = {
            id: uuid(),
            owner_key: input.ownerKey,
            container_id: input.containerId,
            workspace_id: input.workspaceId,
            scopes: [...input.scopes],
            since: Date.now(),
            reason: input.reason,
        }
        entries.set(entry.container_id, entry)
        onAdd?.({ ...entry, scopes: [...entry.scopes] })
        return entry
    }

    /** Report whether the given worker slot or kernel owner key is currently quarantined. */
    function isOwnerQuarantined(ownerKey: string): boolean {
        return [...entries.values()].some((entry) => entry.owner_key === ownerKey)
    }

    /** Report whether any requested write scope overlaps a quarantined mount in this workspace. */
    function hasConflictingScope(workspaceId: string, requestedScopes: readonly string[]): boolean {
        return [...entries.values()].some(
            (entry) => entry.workspace_id === workspaceId && scopesOverlap(entry.scopes, requestedScopes),
        )
    }

    /** Remove a quarantine entry once reconciliation confirms the container no longer exists. */
    function clearContainer(containerId: string): boolean {
        return entries.delete(containerId)
    }

    /** Clear every quarantine entry after a full verified orphan reconciliation pass. */
    function clearAll(): number {
        const count = entries.size
        entries.clear()
        return count
    }

    /** Return detached snapshots of all currently quarantined containers. */
    function list(): QuarantineEntry[] {
        return [...entries.values()].map((entry) => ({ ...entry, scopes: [...entry.scopes] }))
    }

    return { add, isOwnerQuarantined, hasConflictingScope, clearContainer, clearAll, list }
}

/** Exposes quarantine inspection and clearing operations to lifecycle and daemon modules. */
export type QuarantineLedger = ReturnType<typeof createQuarantineLedger>
