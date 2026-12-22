import type { RpcCallOptions } from 'mixia-rpc'
import type { SandboxReconcileSummary, SandboxStatusSnapshot } from 'mixia-sandbox'
import type { SupervisorConfig } from '../config/schema.js'
import type { DaemonLogger } from '../logging/store.js'
import type { VersionRegistry } from '../versions/registry.js'
import type { SupervisorObservers, SupervisorStatus, VersionSwitchResult } from './events.js'
import type { Reconciler } from './reconcile.js'
import type { RecoveryStore } from './recovery.js'
import type { DaemonSandboxController } from './sandbox.js'

/** Configures the mixia-daemon direct runtime and process supervisor. */
export interface SupervisorOptions {
    dataDir: string
    config: SupervisorConfig
    registry: VersionRegistry
    recovery: RecoveryStore
    reconcilers?: Reconciler[]
    baseEnv?: NodeJS.ProcessEnv
    kernelEntry?: URL
    workerEntry?: URL
    sandbox?: DaemonSandboxController
    logger?: DaemonLogger
    observers?: SupervisorObservers
}

/** Supervises the mixia-cli process lifecycle, heartbeats, recovery, versions and RPC proxying. */
export interface Supervisor {
    /** Start supervising the active mixia-core version and wait until ready. */
    start(): Promise<void>
    /** Gracefully drain and stop mixia-core without scheduling a restart. */
    drain(timeoutMs?: number): Promise<{ drained: boolean; cancelled_kernels: number }>
    /** Gracefully stop the supervisor, cancelling any pending restart timer. */
    stop(timeoutMs?: number): Promise<void>
    /** Gracefully drain and restart mixia-core, resetting any tripped circuit breaker. */
    restart(timeoutMs?: number): Promise<{ restarted: true; version: string; pid: number | null }>
    /** Drain current core, switch to target version and rollback automatically if startup fails. */
    switchVersion(
        versionId: string,
        options?: { drainTimeoutMs?: number; rollbackOnFailure?: boolean },
    ): Promise<VersionSwitchResult>
    /** Forward one JSON-RPC 2.0 call to the running mixia-cli instance when ready. */
    callCore<T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        options?: RpcCallOptions,
    ): Promise<T>
    /** Return the current operational status snapshot of the supervisor. */
    status(): SupervisorStatus
    /** Return the detailed sandbox status snapshot including active and quarantined containers. */
    sandboxStatus(): SandboxStatusSnapshot
    /** Trigger immediate Docker orphan container reconciliation and quarantine clearing. */
    reconcileSandbox(): Promise<SandboxReconcileSummary>
    /** Return the currently running core version ID, if any. */
    runningVersionId(): string | undefined
    /** Return the recent bounded stderr lines captured from the current or last core child. */
    stderrTail(): string[]
}
