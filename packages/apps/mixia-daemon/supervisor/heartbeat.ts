/** Snapshot returned by mixia-core's server.heartbeat RPC method. */
export interface HeartbeatSnapshot {
    status: 'ok'
    time: number
    uptime_ms: number
    active_tasks: number
    pending_permissions: number
}

/** Configures periodic heartbeat polling against the supervised mixia-cli process. */
export interface HeartbeatMonitorOptions {
    intervalMs: number
    timeoutMs: number
    maxMissed: number
    probe: (timeoutMs: number) => Promise<HeartbeatSnapshot>
    onHealthy: (snapshot: HeartbeatSnapshot) => void
    onMissed?: (consecutiveMissed: number, error: Error) => void
    onUnhealthy: (reason: 'heartbeat_timeout') => void
}

/** Controls non-overlapping periodic server.heartbeat probing. */
export interface HeartbeatMonitor {
    /** Begin periodic health checks after core startup verification succeeds. */
    start(): void
    /** Stop polling and cancel any scheduled timer cleanly. */
    stop(): void
    /** Return the most recently observed healthy heartbeat snapshot, if any. */
    lastSnapshot(): HeartbeatSnapshot | undefined
    /** Return the current consecutive missed heartbeat counter. */
    missedCount(): number
}

/** Run non-overlapping server.heartbeat probes and detect hung core processes cleanly. */
export function createHeartbeatMonitor(options: HeartbeatMonitorOptions): HeartbeatMonitor {
    let running = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let consecutiveMissed = 0
    let latest: HeartbeatSnapshot | undefined

    /** Schedule the next heartbeat probe if the monitor is still active. */
    function scheduleNext() {
        if (!running) {
            return
        }
        timer = setTimeout(() => {
            void tick()
        }, options.intervalMs)
        timer.unref()
    }

    /** Execute one bounded heartbeat probe and update health or trigger recovery. */
    async function tick() {
        if (!running) {
            return
        }
        try {
            const snapshot = await options.probe(options.timeoutMs)
            if (!running) {
                return
            }
            consecutiveMissed = 0
            latest = snapshot
            options.onHealthy(snapshot)
            scheduleNext()
        } catch (error) {
            if (!running) {
                return
            }
            consecutiveMissed += 1
            const failure = error instanceof Error ? error : new Error('Heartbeat failed')
            options.onMissed?.(consecutiveMissed, failure)
            if (consecutiveMissed >= options.maxMissed) {
                stop()
                options.onUnhealthy('heartbeat_timeout')
                return
            }
            scheduleNext()
        }
    }

    /** Start periodic monitoring from a clean missed-count baseline. */
    function start() {
        if (running) {
            return
        }
        running = true
        consecutiveMissed = 0
        scheduleNext()
    }

    /** Halt future probes and disarm any pending interval timer. */
    function stop() {
        running = false
        if (timer) {
            clearTimeout(timer)
            timer = undefined
        }
    }

    return {
        start,
        stop,
        /** Return the latest healthy heartbeat snapshot observed, if any. */
        lastSnapshot: () => latest,
        /** Return the current count of consecutive missed heartbeats. */
        missedCount: () => consecutiveMissed,
    }
}
