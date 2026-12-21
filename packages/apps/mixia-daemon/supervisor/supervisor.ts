import type { SandboxStatusSnapshot } from 'mixia-sandbox'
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
        ...(options.sandbox ? [options.sandbox.reconciler] : []),
        createInterruptedSessionReconciler(options.recovery),
        ...(options.reconcilers ?? []),
    ]

    const disabledSandbox: SandboxStatusSnapshot = {
        enabled: false,
        healthy: true,
        active_containers: 0,
        quarantined_count: 0,
        containers: [],
        quarantined: [],
    }

    let state: SupervisorState = 'stopped'
    let current: ManagedCoreProcess | undefined
    let monitor: HeartbeatMonitor | undefined
    let lastHeartbeat: HeartbeatSnapshot | undefined
    let lastStderr: string[] = []
    let shuttingDown = false
    let intendedStop: ManagedCoreProcess | undefined

    /** Choose a severity level matching the operational significance of one daemon event. */
    function eventLevel(type: DaemonEvent['type']) {
        if (
            type === 'core_crashed' ||
            type === 'core_degraded' ||
            type === 'recovery_write_failed' ||
            type === 'sandbox_quarantined'
        ) {
            return 'error' as const
        }
        if (type === 'core_restarting' || type === 'session_interrupted') {
            return 'warn' as const
        }
        return 'info' as const
    }

    /** Publish one structured daemon.event notification with current timestamp and state. */
    function emit(partial: Omit<DaemonEvent, 'time' | 'state'>) {
        const full: DaemonEvent = { ...partial, time: Date.now(), state }
        options.logger?.daemon(eventLevel(partial.type), 'supervisor', partial.reason ?? partial.type, {
            ...(partial.pid === undefined ? {} : { pid: partial.pid }),
            data: {
                event: partial.type,
                state,
                ...(partial.version ? { version: partial.version } : {}),
                ...(partial.previous_version ? { previous_version: partial.previous_version } : {}),
                ...(partial.attempt === undefined ? {} : { attempt: partial.attempt }),
            },
        })
        options.observers?.onDaemonEvent?.(full)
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

    /** Forward runtime.event notifications from core, log operational faults and update recovery. */
    function handleCoreNotification(method: string, params: Record<string, unknown>) {
        if (method !== 'runtime.event') {
            return
        }
        const type = typeof params.type === 'string' ? params.type : 'runtime_event'
        const level =
            type === 'task_failed' || type === 'checkpoint_failed'
                ? 'error'
                : type === 'task_cancelled' || type === 'workspace_conflict'
                  ? 'warn'
                  : 'debug'
        options.logger?.daemon(level, 'runtime', type, {
            ...(typeof params.tid === 'string' ? { tid: params.tid } : {}),
            ...(typeof params.kernel_tid === 'string' ? { kernel_tid: params.kernel_tid } : {}),
            ...(typeof params.workspace_id === 'string' ? { workspace_id: params.workspace_id } : {}),
            ...(typeof params.error_code === 'string' ? { code: params.error_code } : {}),
        })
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
            baseEnv: options.baseEnv,
            kernelEntry: options.kernelEntry,
            workerEntry: options.workerEntry,
            sandbox: options.sandbox,
            logger: options.logger,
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
                sandbox: options.sandbox?.status() ?? disabledSandbox,
            }),
        /** Return the detailed sandbox status snapshot including active and quarantined containers. */
        sandboxStatus: () => options.sandbox?.status() ?? disabledSandbox,
        /** Reconcile orphaned Docker containers and clear resolved quarantine entries. */
        reconcileSandbox: () =>
            options.sandbox
                ? options.sandbox.reconcile('manual')
                : Promise.resolve({ cleaned: 0, cleared_quarantine: 0, remaining_quarantine: 0 }),
        /** Return the currently running core version ID, if any. */
        runningVersionId: () => current?.versionId,
        /** Return recent bounded stderr diagnostic lines from the active or previous child. */
        stderrTail: () => current?.stderrTail() ?? lastStderr,
    }
}
