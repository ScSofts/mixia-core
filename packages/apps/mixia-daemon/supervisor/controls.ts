import { checkRpc, rpcError, type RpcCallOptions } from 'mixia-rpc'
import type { SupervisorConfig } from '../config/schema.js'
import { loadSecretsFile, summarizeSecrets, type SecretMap } from '../security/secrets.js'
import type { CoreVersionTarget, VersionRegistry } from '../versions/registry.js'
import type { DaemonEvent, SupervisorState } from './events.js'
import { executeVersionSwitch, recordCoreCallEffects, reloadCoreSecrets } from './lifecycle.js'
import type { ManagedCoreProcess } from './process.js'
import type { ReconcileReason } from './reconcile.js'
import type { RecoveryStore } from './recovery.js'

/** Internal supervisor primitives wired into public control operations. */
export interface ControlDependencies {
    config: SupervisorConfig
    secretsFile: string
    registry: VersionRegistry
    recovery: RecoveryStore
    serialize: <T>(work: () => Promise<T>) => Promise<T>
    getState: () => SupervisorState
    setState: (state: SupervisorState) => void
    setShuttingDown: (value: boolean) => void
    getCurrent: () => ManagedCoreProcess | undefined
    getSecrets: () => SecretMap
    setSecrets: (secrets: SecretMap) => void
    clearRestartTimer: () => void
    resetRecovery: () => void
    stopCurrent: (drainTimeoutMs: number) => Promise<{ drained: boolean; cancelled_kernels: number }>
    launchTarget: (
        target: CoreVersionTarget,
        reason: ReconcileReason,
        previousPid?: number,
    ) => Promise<ManagedCoreProcess>
    emit: (event: Omit<DaemonEvent, 'time' | 'state'>) => void
}

/** Build the serialized public lifecycle, version-switch, secret-reload and RPC proxy methods. */
export function createSupervisorControls(deps: ControlDependencies) {
    /** Load secrets and start the active core version cleanly. */
    function start() {
        return deps.serialize(async () => {
            const current = deps.getState()
            checkRpc(current === 'stopped' || current === 'degraded', 'Supervisor already active', 'BUSY')
            deps.setShuttingDown(false)
            deps.clearRestartTimer()
            deps.setSecrets(await loadSecretsFile(deps.secretsFile))
            await deps.launchTarget(deps.registry.active(), 'startup')
        })
    }

    /** Gracefully drain and stop mixia-core without scheduling an automatic restart. */
    function drain(timeoutMs = deps.config.drain_timeout_ms) {
        return deps.serialize(() => {
            deps.clearRestartTimer()
            return deps.stopCurrent(timeoutMs)
        })
    }

    /** Shut down the supervisor permanently and drain any active core process. */
    function stop(timeoutMs = deps.config.drain_timeout_ms) {
        return deps.serialize(async () => {
            deps.setShuttingDown(true)
            deps.clearRestartTimer()
            await deps.stopCurrent(timeoutMs)
        })
    }

    /** Reset circuit breaker, reload secrets and drain-and-restart core cleanly. */
    function restart(timeoutMs = deps.config.drain_timeout_ms) {
        return deps.serialize(async () => {
            deps.setShuttingDown(false)
            deps.resetRecovery()
            const previousPid = deps.getCurrent()?.pid
            await deps.stopCurrent(timeoutMs)
            deps.setSecrets(await loadSecretsFile(deps.secretsFile))
            const proc = await deps.launchTarget(deps.registry.active(), 'restart', previousPid)
            return { restarted: true as const, version: proc.versionId, pid: proc.pid ?? null }
        })
    }

    /** Drain current core, launch target version and automatically rollback on failure. */
    function switchVersion(
        versionId: string,
        switchOptions: { drainTimeoutMs?: number; rollbackOnFailure?: boolean } = {},
    ) {
        return deps.serialize(() => {
            deps.resetRecovery()
            return executeVersionSwitch({
                versionId,
                drainTimeoutMs: switchOptions.drainTimeoutMs ?? deps.config.drain_timeout_ms,
                rollbackOnFailure: switchOptions.rollbackOnFailure ?? true,
                registry: deps.registry,
                previousPid: deps.getCurrent()?.pid,
                stopCurrent: deps.stopCurrent,
                launchTarget: deps.launchTarget,
                /** Transition supervisor state to degraded when rollback is disabled. */
                markDegraded: () => deps.setState('degraded'),
                emit: deps.emit,
            })
        })
    }

    /** Reload secrets.env and optionally trigger a serialized restart of the active core. */
    function reloadSecrets(reloadOptions: { restart?: boolean } = {}) {
        return reloadCoreSecrets({
            secretsFile: deps.secretsFile,
            hasActiveCore: deps.getCurrent() !== undefined,
            restartRequested: reloadOptions.restart,
            applySecrets: deps.setSecrets,
            emit: deps.emit,
            restartCore: restart,
        })
    }

    /** Forward one RPC call to the ready core process and record recovery side effects. */
    async function callCore<T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        callOptions?: RpcCallOptions,
    ): Promise<T> {
        const proc = deps.getCurrent()
        const state = deps.getState()
        if (!proc || state !== 'ready') {
            throw rpcError('CORE_UNAVAILABLE', `Core is currently ${state}`, -32000)
        }
        const result = await proc.peer.call<T>(method, params, callOptions)
        await recordCoreCallEffects(method, params, result, deps.recovery)
        return result
    }

    return {
        start,
        drain,
        stop,
        restart,
        switchVersion,
        reloadSecrets,
        /** Return configured provider secret key names without exposing values. */
        secretKeys: () => summarizeSecrets(deps.getSecrets()),
        callCore,
    }
}
