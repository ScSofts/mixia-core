/** Configures exponential restart backoff and rolling-window circuit breaking. */
export interface RestartPolicyOptions {
    baseMs: number
    maxMs: number
    maxRestarts: number
    windowMs: number
    stableMs: number
    random?: () => number
}

/** Decision returned when recording an unexpected child failure. */
export interface CrashDecision {
    allowed: boolean
    delayMs: number
    crashesInWindow: number
    totalRestarts: number
}

/** Point-in-time operational summary of restart policy state. */
export interface RestartPolicySnapshot {
    totalRestarts: number
    consecutiveFailures: number
    crashesInWindow: number
    tripped: boolean
}

/** Tracks restart frequency, exponential jittered backoff and circuit-breaker state. */
export interface RestartPolicy {
    /** Record an unexpected failure and return whether an automatic restart is allowed. */
    recordCrash(now?: number): CrashDecision
    /** Mark core healthy at the given timestamp, resetting consecutive backoff once stable. */
    recordHealthy(startedAt: number, now?: number): void
    /** Clear the rolling crash window and circuit breaker after explicit operator restart. */
    reset(): void
    /** Inspect current counters and circuit-breaker status. */
    snapshot(now?: number): RestartPolicySnapshot
}

/** Create a pure exponential backoff and circuit-breaker policy for process supervision. */
export function createRestartPolicy(options: RestartPolicyOptions): RestartPolicy {
    const rand = options.random ?? Math.random
    let crashes: number[] = []
    let consecutiveFailures = 0
    let totalRestarts = 0
    let tripped = false

    /** Retain only crash timestamps that fall within the active rolling window. */
    function prune(now: number) {
        const cutoff = now - options.windowMs
        crashes = crashes.filter((time) => time > cutoff)
    }

    /** Compute jittered exponential delay within +/-20% of the base power-of-two curve. */
    function computeDelay(attempt: number): number {
        const raw = Math.min(options.maxMs, options.baseMs * 2 ** Math.max(0, attempt - 1))
        const factor = 0.8 + rand() * 0.4
        return Math.max(0, Math.round(raw * factor))
    }

    /** Record one unexpected crash and decide whether to schedule a restart or trip degraded. */
    function recordCrash(now = Date.now()): CrashDecision {
        prune(now)
        crashes.push(now)
        consecutiveFailures += 1
        if (crashes.length > options.maxRestarts) {
            tripped = true
            return {
                allowed: false,
                delayMs: 0,
                crashesInWindow: crashes.length,
                totalRestarts,
            }
        }
        totalRestarts += 1
        return {
            allowed: true,
            delayMs: computeDelay(consecutiveFailures),
            crashesInWindow: crashes.length,
            totalRestarts,
        }
    }

    /** Reset consecutive backoff once the child has remained healthy for stableMs. */
    function recordHealthy(startedAt: number, now = Date.now()) {
        if (now - startedAt >= options.stableMs) {
            consecutiveFailures = 0
        }
    }

    /** Clear crash history and circuit breaker on explicit operator action. */
    function reset() {
        crashes = []
        consecutiveFailures = 0
        tripped = false
    }

    /** Return an immutable view of current restart metrics. */
    function snapshot(now = Date.now()): RestartPolicySnapshot {
        prune(now)
        return {
            totalRestarts,
            consecutiveFailures,
            crashesInWindow: crashes.length,
            tripped,
        }
    }

    return { recordCrash, recordHealthy, reset, snapshot }
}
