import type { SupervisorConfig } from '../config/schema.js'
import { defaultCoreEntry } from '../init/home.js'
import type { DaemonLogger } from '../logging/store.js'
import { buildCoreEnvironment } from '../security/environment.js'
import type { CoreVersionTarget } from '../versions/registry.js'
import { launchDirectCore } from './direct.js'
import type { DaemonEvent, SupervisorState } from './events.js'
import { createHeartbeatMonitor, type HeartbeatMonitor, type HeartbeatSnapshot } from './heartbeat.js'
import { reconcileStartedCore } from './lifecycle.js'
import { spawnCoreProcess, type CoreExitInfo, type ManagedCoreProcess } from './process.js'
import { runReconcilers, type ReconcileReason, type Reconciler } from './reconcile.js'
import type { RecoveryStore } from './recovery.js'
import type { DaemonSandboxController } from './sandbox.js'

/** Create and immediately start a heartbeat monitor attached to one verified core process. */
export function startCoreHeartbeat(params: {
    proc: ManagedCoreProcess
    config: SupervisorConfig
    onHealthy: (snapshot: HeartbeatSnapshot) => void
    onUnhealthy: (reason: 'heartbeat_timeout') => void
}): HeartbeatMonitor {
    const monitor = createHeartbeatMonitor({
        intervalMs: params.config.heartbeat_interval_ms,
        timeoutMs: params.config.heartbeat_timeout_ms,
        maxMissed: params.config.max_missed_heartbeats,
        /** Probe server.heartbeat on the active core process. */
        probe: (timeoutMs) => params.proc.probeHeartbeat(timeoutMs),
        onHealthy: params.onHealthy,
        onUnhealthy: params.onUnhealthy,
    })
    monitor.start()
    return monitor
}

/** Parameters required to launch, verify and reconcile one direct or external core instance. */
export interface LaunchParams {
    target: CoreVersionTarget
    reason: ReconcileReason
    previousPid?: number
    dataDir: string
    config: SupervisorConfig
    baseEnv?: NodeJS.ProcessEnv
    kernelEntry?: URL
    workerEntry?: URL
    sandbox?: DaemonSandboxController
    logger?: DaemonLogger
    reconcilers: readonly Reconciler[]
    recovery: RecoveryStore
    setState: (state: SupervisorState) => void
    emit: (event: Omit<DaemonEvent, 'time' | 'state'>) => void
    onNotification: (method: string, params: Record<string, unknown>) => void
    onExit: (proc: ManagedCoreProcess, info: CoreExitInfo) => void
    onMarkIntendedStop: (proc: ManagedCoreProcess) => void
    onRecordStderr: (lines: string[]) => void
}

/** Determine whether a target runs mixia-core directly inside daemon instead of spawning mixia-cli. */
function isDirectTarget(target: CoreVersionTarget): boolean {
    return target.mode === 'direct' || (!target.mode && target.entry === defaultCoreEntry())
}

/** Open either the direct in-daemon runtime or an explicitly registered external core target. */
function openTarget(params: LaunchParams): Promise<ManagedCoreProcess> {
    if (isDirectTarget(params.target)) {
        return launchDirectCore({
            target: params.target,
            dataDir: params.dataDir,
            workspace: params.config.workspace,
            kernelEntry: params.kernelEntry,
            workerEntry: params.workerEntry,
            sandbox: params.sandbox,
            onLog: params.logger?.write,
            onNotification: params.onNotification,
        })
    }
    const proc = spawnCoreProcess({
        target: params.target,
        dataDir: params.dataDir,
        workspace: params.config.workspace,
        env: buildCoreEnvironment(params.baseEnv),
        stderrLimit: params.config.stderr_buffer_lines,
        /** Forward external core stderr lines into the daemon log category. */
        onStderrLine: (line, pid) => params.logger?.daemon('warn', 'core.stderr', line, { pid }),
        onNotification: params.onNotification,
        /** Forward child exit notifications paired with the exiting process handle. */
        onExit: (info) => params.onExit(proc, info),
    })
    return Promise.resolve(proc)
}

/** Launch a target core version, verify startup health, and run pre/post reconcilers. */
export async function launchVerifiedCore(
    params: LaunchParams,
): Promise<{ proc: ManagedCoreProcess; heartbeat: HeartbeatSnapshot }> {
    params.setState('starting')
    params.emit({ type: 'core_starting', version: params.target.id, reason: params.reason })
    await runReconcilers(params.reconcilers, {
        phase: 'pre_spawn',
        dataDir: params.dataDir,
        previousPid: params.previousPid,
        reason: params.reason,
        knownActiveKernels: params.recovery.activeKernelIds(),
    })
    const proc = await openTarget(params)
    try {
        const { heartbeat } = await proc.verifyStartup(params.config.startup_timeout_ms)
        params.setState('reconciling')
        await reconcileStartedCore({
            proc,
            reconcilers: params.reconcilers,
            dataDir: params.dataDir,
            reason: params.reason,
            previousPid: params.previousPid,
            startupTimeoutMs: params.config.startup_timeout_ms,
            recovery: params.recovery,
            emit: params.emit,
        })
        return { proc, heartbeat }
    } catch (error) {
        params.onMarkIntendedStop(proc)
        params.onRecordStderr(proc.stderrTail())
        await proc.forceKill()
        throw error
    }
}

/** Force-kill a failing core process and emit the core_crashed lifecycle event. */
export async function crashFailedCore(params: {
    proc: ManagedCoreProcess
    reason: 'crash' | 'heartbeat_timeout'
    detail?: string
    emit: (event: Omit<DaemonEvent, 'time' | 'state'>) => void
    onMarkIntendedStop: (proc: ManagedCoreProcess) => void
    onRecordStderr: (lines: string[]) => void
}) {
    params.onMarkIntendedStop(params.proc)
    params.onRecordStderr(params.proc.stderrTail())
    await params.proc.forceKill()
    const failureReason = params.detail ? `${params.reason}: ${params.detail}` : params.reason
    params.emit({
        type: 'core_crashed',
        version: params.proc.versionId,
        pid: params.proc.pid,
        reason: failureReason,
    })
}

/** Gracefully drain and terminate a running core process, emitting lifecycle events. */
export async function stopManagedCore(params: {
    proc?: ManagedCoreProcess
    drainTimeoutMs: number
    killGraceMs: number
    setState: (state: SupervisorState) => void
    emit: (event: Omit<DaemonEvent, 'time' | 'state'>) => void
    onMarkIntendedStop: (proc: ManagedCoreProcess) => void
    onRecordStderr: (lines: string[]) => void
}) {
    if (!params.proc) {
        params.setState('stopped')
        return { drained: true, cancelled_kernels: 0 }
    }
    params.setState('draining')
    params.emit({ type: 'core_draining', version: params.proc.versionId, pid: params.proc.pid })
    params.onMarkIntendedStop(params.proc)
    const outcome = await params.proc.gracefulStop(params.drainTimeoutMs, params.killGraceMs)
    params.onRecordStderr(params.proc.stderrTail())
    params.setState('stopped')
    params.emit({ type: 'core_stopped', version: params.proc.versionId, pid: params.proc.pid })
    return outcome
}
