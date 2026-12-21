import type { LogSink } from 'mixia-core'
import type { SandboxConfig } from './config/schema.js'
import type { DockerClient } from './docker/client.js'
import { reconcileHomeContainers, type SandboxReconcileSummary } from './runtime/manager.js'
import type { QuarantineLedger } from './runtime/quarantine.js'

/** Minimal reconciler context subset matching mixia-daemon's pre_spawn reconciler hook. */
export interface SandboxReconcileContext {
    readonly phase: 'pre_spawn' | 'post_start'
    readonly dataDir: string
    readonly reason: string
}

/** Dependencies required to reconcile orphaned Docker containers before core starts. */
export interface SandboxReconcilerOptions {
    readonly config: SandboxConfig
    readonly docker: DockerClient
    readonly quarantine: QuarantineLedger
    readonly onLog?: LogSink
    readonly onReconciled?: (summary: SandboxReconcileSummary, reason: string) => void
}

/**
 * Create a daemon pre_spawn reconciler that verifies Docker reachability and removes
 * orphaned Mixia-managed containers for this home before accepting overlapping writes.
 */
export function createSandboxReconciler(options: SandboxReconcilerOptions) {
    return {
        name: 'sandbox-containers',
        phase: 'pre_spawn' as const,
        /** Clean orphaned containers labeled for this Mixia home when sandbox is enabled. */
        reconcile: async (context: SandboxReconcileContext) => {
            if (!options.config.enabled) {
                return { name: 'sandbox-containers', cleaned: 0, interrupted: [] }
            }
            await options.docker.ping()
            const summary = await reconcileHomeContainers({
                docker: options.docker,
                dataDir: context.dataDir,
                quarantine: options.quarantine,
                cleanupTimeoutMs: options.config.cleanup_timeout_ms,
                onLog: options.onLog,
            })
            options.onReconciled?.(summary, context.reason)
            return {
                name: 'sandbox-containers',
                cleaned: summary.cleaned,
                interrupted: [],
            }
        },
    }
}
