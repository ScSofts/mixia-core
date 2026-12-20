import type { SecretMap } from '../security/secrets.js'
import type { CoreVersionTarget } from '../versions/registry.js'
import type { Supervisor, SupervisorOptions } from './contracts.js'
import { createSupervisorControls } from './controls.js'
import type { DaemonEvent, SupervisorState } from './events.js'
import type { HeartbeatMonitor, HeartbeatSnapshot } from './heartbeat.js'
import { createSerializer } from '../shared/serialize.js'
import { buildSupervisorStatus } from './lifecycle.js'
import type { CoreExitInfo, ManagedCoreProcess } from './process.js'
import {
    createInterruptedSessionReconciler,
    createStaleLeaseReconciler,
    type ReconcileReason,
    type Reconciler,
} from './reconcile.js'
import { createRecoveryLoop } from './recovery-loop.js'
import { crashFailedCore, launchVerifiedCore, startCoreHeartbeat, stopManagedCore } from './runner.js'

/** Re-export supervisor contract interfaces for callers. */
export type { Supervisor, SupervisorOptions }

/** Create a serialized process supervisor managing one mixia-cli instance per Mixia home. */
export function createSupervisor(options: SupervisorOptions): Supervisor {
    const startedDaemonAt = Date.now()
    const serialize = createSerializer()
    const reconcilers: Reconciler[] = [
        createStaleLeaseReconciler(),
        createInterruptedSessionReconciler(options.recovery),
        ...(options.reconcilers ?? []),
    ]

    let state: SupervisorState = 'stopped'
    let current: ManagedCoreProcess | undefined
    let monitor: HeartbeatMonitor | undefined
    let lastHeartbeat: HeartbeatSnapshot | undefined
    let lastStderr: string[] = []
    let secrets: SecretMap = {}
    let shuttingDown = false
    let intendedStop: ManagedCoreProcess | undefined

    /** Publish one structured daemon.event notification with current timestamp and state. */
    function emit(partial: Omit<DaemonEvent, 'time' | 'state'>) {
        options.observers?.onDaemonEvent?.({ ...partial, time: Date.now(), state })
    }

    /** Update the current supervisor lifecycle state. */
    function setState(next: SupervisorState) {
        state = next
    }

    /** Record an intentional stop marker before killing or draining a child process. */
    function markIntendedStop(proc: ManagedCoreProcess) {
        intendedStop = proc
    }

    /** Preserve recent stderr lines captured from a stopped or failed core child. */
    function recordStderr(lines: string[]) {
        lastStderr = lines
    }

    /** Stop and detach the active heartbeat monitor. */
    function stopHeartbeat() {
        monitor?.stop()
        monitor = undefined
    }

    /** Forward runtime.event notifications from mixia-cli and update kernel tracking. */
    function handleCoreNotification(method: string, params: Record<string, unknown>) {
        if (method !== 'runtime.event') {
            return
        }
        void options.recovery.trackRuntimeEvent(params).catch(() => emit({ type: 'recovery_write_failed' }))
        options.observers?.onRuntimeEvent?.(params)
    }

    const recoveryLoop = createRecoveryLoop({
        config: options.config,
        registry: options.registry,
        serialize,
        /** Report whether intentional shutdown is in progress. */
        isShuttingDown: () => shuttingDown,
        /** Read the current supervisor lifecycle state. */
        getState: () => state,
        setState,
        /** Launch the currently active core version during automatic crash recovery. */
        launchActive: (reason, previousPid) => launchTarget(options.registry.active(), reason, previousPid),
        emit,
    })

    /** Attach a non-overlapping heartbeat monitor to a verified core process. */
    function attachHeartbeat(proc: ManagedCoreProcess) {
        stopHeartbeat()
        monitor = startCoreHeartbeat({
            proc,
            config: options.config,
            /** Record healthy heartbeat metrics and clear backoff after stableMs. */
            onHealthy: (snapshot) => {
                lastHeartbeat = snapshot
                recoveryLoop.recordHealthy(proc.startedAt)
            },
            /** Trigger forced termination and crash recovery after consecutive missed heartbeats. */
            onUnhealthy: (reason) => void handleUnexpectedFailure(proc, reason),
        })
    }

    /** Launch, verify, reconcile and promote one target core version to ready. */
    async function launchTarget(target: CoreVersionTarget, reason: ReconcileReason, previousPid?: number) {
        await options.recovery.flush()
        const { proc, heartbeat } = await launchVerifiedCore({
            target,
            reason,
            previousPid,
            dataDir: options.dataDir,
            config: options.config,
            secrets,
            baseEnv: options.baseEnv,
            reconcilers,
            recovery: options.recovery,
            setState,
            emit,
            onNotification: handleCoreNotification,
            /** Forward child exit events into the supervisor exit handler. */
            onExit: (exitedProc, info) => void handleProcessExit(exitedProc, info),
            onMarkIntendedStop: markIntendedStop,
            onRecordStderr: recordStderr,
        })
        lastHeartbeat = heartbeat
        current = proc
        state = 'ready'
        attachHeartbeat(proc)
        emit({ type: 'core_ready', version: target.id, pid: proc.pid })
        return proc
    }

    /** Drain and terminate the currently running core process if present. */
    async function stopCurrent(drainTimeoutMs: number) {
        stopHeartbeat()
        const proc = current
        current = undefined
        const outcome = await stopManagedCore({
            proc,
            drainTimeoutMs,
            killGraceMs: options.config.kill_grace_ms,
            setState,
            emit,
            onMarkIntendedStop: markIntendedStop,
            onRecordStderr: recordStderr,
        })
        await options.recovery.flush()
        return outcome
    }

    /** React to an unexpected child exit when not caused by an intentional stop or drain. */
    async function handleProcessExit(proc: ManagedCoreProcess, info: CoreExitInfo) {
        if (shuttingDown || intendedStop === proc || current !== proc) {
            return
        }
        const detail = info.signal ? `signal ${info.signal}` : `exit code ${info.code ?? 'unknown'}`
        await handleUnexpectedFailure(proc, 'crash', detail)
    }

    /** Kill a failing core process and schedule backoff restart or trip the circuit breaker. */
    function handleUnexpectedFailure(
        proc: ManagedCoreProcess,
        reason: 'crash' | 'heartbeat_timeout',
        detail?: string,
    ) {
        return serialize(async () => {
            if (shuttingDown || current !== proc) {
                return
            }
            stopHeartbeat()
            state = 'restarting'
            current = undefined
            await crashFailedCore({
                proc,
                reason,
                detail,
                emit,
                onMarkIntendedStop: markIntendedStop,
                onRecordStderr: recordStderr,
            })
            recoveryLoop.schedule(reason, proc.pid)
        })
    }

    const controls = createSupervisorControls({
        config: options.config,
        secretsFile: options.secretsFile,
        registry: options.registry,
        recovery: options.recovery,
        serialize,
        /** Read current supervisor lifecycle state. */
        getState: () => state,
        setState,
        /** Update the intentional shutdown flag. */
        setShuttingDown: (value) => {
            shuttingDown = value
        },
        /** Read the currently managed core process handle. */
        getCurrent: () => current,
        /** Read the latest loaded secrets map. */
        getSecrets: () => secrets,
        /** Replace the active secrets map. */
        setSecrets: (next) => {
            secrets = next
        },
        clearRestartTimer: recoveryLoop.clearTimer,
        resetRecovery: recoveryLoop.reset,
        stopCurrent,
        launchTarget,
        emit,
    })

    return {
        ...controls,
        /** Return the current operational status snapshot of the supervisor. */
        status: () =>
            buildSupervisorStatus({
                state,
                activeVersion: options.registry.active().id,
                current,
                startedDaemonAt,
                lastHeartbeat,
                missedHeartbeats: monitor?.missedCount() ?? 0,
                metrics: recoveryLoop.snapshot(),
                recoverableSessions: options.recovery.list().length,
            }),
        /** Return the currently running core version ID, if any. */
        runningVersionId: () => current?.versionId,
        /** Return recent bounded stderr diagnostic lines from the active or previous child. */
        stderrTail: () => current?.stderrTail() ?? lastStderr,
    }
}
