import type { SupervisorConfig } from '../config/schema.js'
import type { VersionRegistry } from '../versions/registry.js'
import { createRestartPolicy } from './backoff.js'
import type { DaemonEvent, SupervisorState } from './events.js'
import type { ReconcileReason } from './reconcile.js'

/** Configures automatic backoff restarts and circuit-breaker transitions after core failures. */
export interface RecoveryLoopOptions {
    config: SupervisorConfig
    registry: VersionRegistry
    serialize: <T>(work: () => Promise<T>) => Promise<T>
    isShuttingDown: () => boolean
    getState: () => SupervisorState
    setState: (state: SupervisorState) => void
    launchActive: (reason: ReconcileReason, previousPid?: number) => Promise<unknown>
    emit: (event: Omit<DaemonEvent, 'time' | 'state'>) => void
}

/** Coordinates jittered backoff restart scheduling and circuit-breaker state transitions. */
export function createRecoveryLoop(options: RecoveryLoopOptions) {
    const policy = createRestartPolicy({
        baseMs: options.config.restart_base_ms,
        maxMs: options.config.restart_max_ms,
        maxRestarts: options.config.max_restarts,
        windowMs: options.config.restart_window_ms,
        stableMs: options.config.stable_ms,
    })
    let timer: ReturnType<typeof setTimeout> | undefined

    /** Cancel any pending automatic restart timer. */
    function clearTimer() {
        if (timer) {
            clearTimeout(timer)
            timer = undefined
        }
    }

    /** Attempt one serialized restart after backoff, chaining into backoff again on startup error. */
    function attempt(reason: 'crash' | 'heartbeat_timeout', previousPid?: number) {
        return options.serialize(async () => {
            if (options.isShuttingDown() || options.getState() !== 'restarting') {
                return
            }
            try {
                await options.launchActive(reason, previousPid)
            } catch (error) {
                const message = error instanceof Error ? error.message : 'Startup failed'
                options.emit({ type: 'core_crashed', version: options.registry.active().id, reason: message })
                schedule(reason, previousPid)
            }
        })
    }

    /** Record one crash and either schedule a delayed restart or open the circuit breaker. */
    function schedule(reason: 'crash' | 'heartbeat_timeout', previousPid?: number) {
        const decision = policy.recordCrash()
        if (!decision.allowed) {
            options.setState('degraded')
            options.emit({
                type: 'core_degraded',
                version: options.registry.active().id,
                reason: `Exceeded ${options.config.max_restarts} restarts within ${options.config.restart_window_ms}ms`,
            })
            return
        }
        options.setState('restarting')
        options.emit({
            type: 'core_restarting',
            version: options.registry.active().id,
            delay_ms: decision.delayMs,
            attempt: decision.crashesInWindow,
            reason,
        })
        clearTimer()
        timer = setTimeout(() => {
            timer = undefined
            void attempt(reason, previousPid)
        }, decision.delayMs)
        timer.unref()
    }

    return {
        schedule,
        clearTimer,
        /** Reset consecutive backoff once the active process stays healthy for stableMs. */
        recordHealthy: (startedAt: number) => policy.recordHealthy(startedAt),
        /** Clear any pending backoff timer and reset the rolling crash window. */
        reset: () => {
            clearTimer()
            policy.reset()
        },
        /** Return current restart counts and circuit-breaker status. */
        snapshot: () => policy.snapshot(),
    }
}
