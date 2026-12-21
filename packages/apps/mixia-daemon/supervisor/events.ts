import type { ProcessInventory } from 'mixia-core'
import type { QuarantineEntry, SandboxStatusSnapshot } from 'mixia-sandbox'
import type { CoreLaunchMode } from '../versions/registry.js'
import type { HeartbeatSnapshot } from './heartbeat.js'
import type { InterruptedSessionRecord } from './recovery.js'

/** Lifecycle state of the supervised mixia-cli core process. */
export type SupervisorState =
    'stopped' | 'starting' | 'reconciling' | 'ready' | 'draining' | 'restarting' | 'degraded'

/**
 * Operational lifecycle event emitted by mixia-daemon over WebSocket as a daemon.event notification.
 * Never includes private conversations, secrets, raw credentials or internal stack traces.
 */
export interface DaemonEvent {
    type:
        | 'core_starting'
        | 'core_ready'
        | 'core_draining'
        | 'core_stopped'
        | 'core_crashed'
        | 'core_restarting'
        | 'core_degraded'
        | 'core_version_switched'
        | 'session_interrupted'
        | 'recovery_write_failed'
        | 'sandbox_quarantined'
        | 'sandbox_reconciled'
    time: number
    state: SupervisorState
    version?: string
    previous_version?: string
    pid?: number
    reason?: string
    delay_ms?: number
    attempt?: number
    session?: InterruptedSessionRecord
    quarantine?: QuarantineEntry
    cleaned?: number
}

/** Operational status snapshot returned by daemon.status. */
export interface SupervisorStatus {
    state: SupervisorState
    mode: CoreLaunchMode | null
    active_version: string
    running_version: string | null
    core_pid: number | null
    daemon_uptime_ms: number
    core_uptime_ms: number | null
    last_heartbeat: HeartbeatSnapshot | null
    missed_heartbeats: number
    restarts: number
    crashes_in_window: number
    circuit_open: boolean
    recoverable_sessions: number
    processes: ProcessInventory | null
    sandbox: Pick<SandboxStatusSnapshot, 'enabled' | 'healthy' | 'active_containers' | 'quarantined_count'>
}

/** Reports the outcome of a version switch operation, including automatic rollback status. */
export interface VersionSwitchResult {
    active: string
    previous: string
    rolled_back: boolean
}

/** Callback invoked when the supervisor publishes a daemon.event or forwarded runtime.event. */
export interface SupervisorObservers {
    onDaemonEvent?: (event: DaemonEvent) => void
    onRuntimeEvent?: (event: Record<string, unknown>) => void
}
