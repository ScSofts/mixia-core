import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isPidStale } from '../config/lease.js'
import type { InterruptedSessionRecord, RecoveryStore, SessionSummary } from './recovery.js'

/** Explains why reconciliation is running during a supervisor lifecycle transition. */
export type ReconcileReason = 'startup' | 'crash' | 'heartbeat_timeout' | 'restart' | 'version_switch'

/** Context supplied to pre-spawn and post-start reconciliation hooks. */
export interface ReconcileContext {
    phase: 'pre_spawn' | 'post_start'
    dataDir: string
    previousPid?: number
    reason: ReconcileReason
    knownActiveKernels: readonly string[]
    listSessions?: () => Promise<readonly SessionSummary[]>
}

/** Structured summary reported by a single reconciler execution. */
export interface ReconcileResult {
    name: string
    cleaned: number
    interrupted: InterruptedSessionRecord[]
}

/**
 * Extension point for external resource reconciliation across core restarts.
 * Built-in reconcilers handle stale CLI leases and interrupted sessions; future
 * Phase 9.5+ sandboxes and mounts plug in here without modifying supervisor flow.
 */
export interface Reconciler {
    readonly name: string
    readonly phase: 'pre_spawn' | 'post_start'
    /** Reconcile stale external state before accepting new work. */
    reconcile(context: ReconcileContext): Promise<ReconcileResult>
}

const terminalStatuses = new Set(['accepted', 'cancelled', 'failed'])

/** Remove a verified stale .cli.pid lease file left behind by an abrupt mixia-cli crash. */
export function createStaleLeaseReconciler(): Reconciler {
    return {
        name: 'stale-cli-lease',
        phase: 'pre_spawn',
        /** Remove a stale .cli.pid file only when its recorded PID is verified dead. */
        reconcile: async (context) => {
            const leasePath = join(context.dataDir, '.cli.pid')
            let raw: string
            try {
                raw = await readFile(leasePath, 'utf8')
            } catch {
                return { name: 'stale-cli-lease', cleaned: 0, interrupted: [] }
            }
            const pid = Number(raw.trim())
            if (!Number.isSafeInteger(pid) || pid <= 0 || !isPidStale(pid)) {
                return { name: 'stale-cli-lease', cleaned: 0, interrupted: [] }
            }
            try {
                await unlink(leasePath)
                return { name: 'stale-cli-lease', cleaned: 1, interrupted: [] }
            } catch {
                return { name: 'stale-cli-lease', cleaned: 0, interrupted: [] }
            }
        },
    }
}

/**
 * Inspect persisted sessions after replacement core startup and record any interrupted
 * sessions for explicit client session.resume without replaying side effects automatically.
 */
export function createInterruptedSessionReconciler(recovery: RecoveryStore): Reconciler {
    return {
        name: 'interrupted-sessions',
        phase: 'post_start',
        /** Query session.list and record any non-terminal or previously active sessions. */
        reconcile: async (context) => {
            if (!context.listSessions) {
                return { name: 'interrupted-sessions', cleaned: 0, interrupted: [] }
            }
            const known = new Set(context.knownActiveKernels)
            const sessions = await context.listSessions()
            const candidates = sessions.filter(
                (session) => !terminalStatuses.has(session.status) || known.has(session.tid),
            )
            const added = await recovery.markInterrupted(candidates, context.reason)
            return {
                name: 'interrupted-sessions',
                cleaned: added.length,
                interrupted: added,
            }
        },
    }
}

/** Execute all reconcilers matching the active phase in order and collect their outcomes. */
export async function runReconcilers(
    reconcilers: readonly Reconciler[],
    context: ReconcileContext,
): Promise<ReconcileResult[]> {
    const results: ReconcileResult[] = []
    const selected = reconcilers.filter((item) => item.phase === context.phase)
    for (const reconciler of selected) {
        results.push(await reconciler.reconcile(context))
    }
    return results
}
