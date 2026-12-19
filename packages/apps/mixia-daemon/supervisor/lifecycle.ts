import { rpcError } from 'mixia-rpc'
import { loadSecretsFile, summarizeSecrets, type SecretMap } from '../security/secrets.js'
import type { CoreVersionTarget, VersionRegistry } from '../versions/registry.js'
import type { RestartPolicySnapshot } from './backoff.js'
import type { DaemonEvent, SupervisorState, SupervisorStatus, VersionSwitchResult } from './events.js'
import type { HeartbeatSnapshot } from './heartbeat.js'
import type { ManagedCoreProcess } from './process.js'
import { runReconcilers, type ReconcileReason, type Reconciler } from './reconcile.js'
import type { RecoveryStore, SessionSummary } from './recovery.js'

/** Create a promise-chain serializer so lifecycle transitions execute strictly one at a time. */
export function createSerializer() {
    let queue: Promise<unknown> = Promise.resolve()
    /** Enqueue one asynchronous lifecycle transition and return its result promise. */
    return function serialize<T>(work: () => Promise<T>): Promise<T> {
        const next = queue.then(work, work)
        queue = next.then(
            () => undefined,
            () => undefined,
        )
        return next
    }
}

/** Validate and project session.list output from mixia-core into SessionSummary records. */
export function parseSessions(raw: unknown): SessionSummary[] {
    if (!Array.isArray(raw)) {
        return []
    }
    return raw.filter(
        (item): item is SessionSummary =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as SessionSummary).tid === 'string' &&
            typeof (item as SessionSummary).workspace_id === 'string' &&
            typeof (item as SessionSummary).status === 'string',
    )
}

/** Update recovery tracking after a successful proxied core call completes. */
export async function recordCoreCallEffects(
    method: string,
    params: Record<string, unknown> | undefined,
    result: unknown,
    recovery: RecoveryStore,
): Promise<void> {
    if (
        (method === 'kernel.start' || method === 'session.resume') &&
        result &&
        typeof result === 'object' &&
        typeof (result as { tid?: unknown }).tid === 'string'
    ) {
        await recovery.trackKernelStart((result as { tid: string }).tid)
    }
    if (method === 'session.resume' && typeof params?.tid === 'string') {
        await recovery.clear(params.tid)
    }
    if (method === 'history.delete' && typeof params?.kernel_tid === 'string') {
        await recovery.clear(params.kernel_tid)
    }
}

/** Run post-start reconcilers against a verified core instance and notify interrupted sessions. */
export async function reconcileStartedCore(params: {
    proc: ManagedCoreProcess
    reconcilers: readonly Reconciler[]
    dataDir: string
    reason: ReconcileReason
    previousPid?: number
    startupTimeoutMs: number
    recovery: RecoveryStore
    emit: (event: Omit<DaemonEvent, 'time' | 'state'>) => void
}): Promise<void> {
    const results = await runReconcilers(params.reconcilers, {
        phase: 'post_start',
        dataDir: params.dataDir,
        previousPid: params.previousPid,
        reason: params.reason,
        knownActiveKernels: params.recovery.activeKernelIds(),
        /** Query persisted sessions from the newly started core instance. */
        listSessions: async () =>
            parseSessions(
                await params.proc.peer.call('session.list', {}, { timeoutMs: params.startupTimeoutMs }),
            ),
    })
    const added = results.flatMap((entry) => entry.interrupted)
    added.forEach((session) => params.emit({ type: 'session_interrupted', session, reason: params.reason }))
}

/** Execute a drain-and-swap version switch with optional automatic rollback on startup failure. */
export async function executeVersionSwitch(params: {
    versionId: string
    drainTimeoutMs: number
    rollbackOnFailure: boolean
    registry: VersionRegistry
    previousPid?: number
    stopCurrent: (timeoutMs: number) => Promise<unknown>
    launchTarget: (
        target: CoreVersionTarget,
        reason: ReconcileReason,
        previousPid?: number,
    ) => Promise<ManagedCoreProcess>
    markDegraded: () => void
    emit: (event: Omit<DaemonEvent, 'time' | 'state'>) => void
}): Promise<VersionSwitchResult> {
    const target = params.registry.get(params.versionId)
    const previous = params.registry.active()
    await params.stopCurrent(params.drainTimeoutMs)
    try {
        await params.launchTarget(target, 'version_switch', params.previousPid)
        await params.registry.setActive(target.id)
        params.emit({
            type: 'core_version_switched',
            version: target.id,
            previous_version: previous.id,
        })
        return { active: target.id, previous: previous.id, rolled_back: false }
    } catch (error) {
        if (!params.rollbackOnFailure) {
            params.markDegraded()
            throw error
        }
        await params.launchTarget(previous, 'version_switch', params.previousPid)
        params.emit({
            type: 'core_version_switched',
            version: previous.id,
            previous_version: target.id,
            reason: 'rollback_after_failed_startup',
        })
        throw rpcError(
            'CONFIG',
            `Failed to switch to version "${target.id}"; rolled back to "${previous.id}"`,
        )
    }
}

/** Assemble the public operational SupervisorStatus snapshot. */
export function buildSupervisorStatus(params: {
    state: SupervisorState
    activeVersion: string
    current?: ManagedCoreProcess
    startedDaemonAt: number
    lastHeartbeat?: HeartbeatSnapshot
    missedHeartbeats: number
    metrics: RestartPolicySnapshot
    recoverableSessions: number
}): SupervisorStatus {
    return {
        state: params.state,
        active_version: params.activeVersion,
        running_version: params.current?.versionId ?? null,
        core_pid: params.current?.pid ?? null,
        daemon_uptime_ms: Math.max(0, Date.now() - params.startedDaemonAt),
        core_uptime_ms: params.current ? Math.max(0, Date.now() - params.current.startedAt) : null,
        last_heartbeat: params.lastHeartbeat ?? null,
        missed_heartbeats: params.missedHeartbeats,
        restarts: params.metrics.totalRestarts,
        crashes_in_window: params.metrics.crashesInWindow,
        circuit_open: params.metrics.tripped,
        recoverable_sessions: params.recoverableSessions,
    }
}

/** Reload secrets.env, notify observers and optionally restart the active core process. */
export async function reloadCoreSecrets(params: {
    secretsFile: string
    hasActiveCore: boolean
    restartRequested?: boolean
    applySecrets: (secrets: SecretMap) => void
    emit: (event: Omit<DaemonEvent, 'time' | 'state'>) => void
    restartCore: () => Promise<unknown>
}) {
    const updated = await loadSecretsFile(params.secretsFile)
    params.applySecrets(updated)
    const keys = summarizeSecrets(updated)
    params.emit({ type: 'secrets_reloaded', keys })
    if (!params.restartRequested || !params.hasActiveCore) {
        return { keys, restarted: false }
    }
    await params.restartCore()
    return { keys, restarted: true }
}
