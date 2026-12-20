import type { ProcessAgentsConfig } from '../contracts.js'
import { check } from '../common.js'

/**
 * Validate separate kernel and reusable worker process entries along with serializable
 * provider settings and per-turn deadline in milliseconds.
 * Settings travel once via private IPC on child startup, never via command-line arguments.
 */
export function processAgents(options: ProcessAgentsConfig): ProcessAgentsConfig {
    check(options.kernel instanceof URL, 'Expected kernel entry URL', 'CONFIG')
    check(options.worker instanceof URL, 'Expected worker entry URL', 'CONFIG')
    check(
        Number.isSafeInteger(options.deadlineMs) &&
            options.deadlineMs > 0 &&
            options.deadlineMs <= 2147483647,
        'Invalid agent deadline',
        'CONFIG',
    )
    return {
        kernel: options.kernel,
        worker: options.worker,
        settings: options.settings,
        deadlineMs: options.deadlineMs,
    }
}
