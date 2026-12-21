import { resolve } from 'node:path'
import type { LogSink } from 'mixia-core'
import type { SandboxConfig } from './config/schema.js'
import { LABEL_HOME_HASH, LABEL_MANAGED } from './docker/args.js'
import type { DockerClient } from './docker/client.js'
import type { MountController } from './mount/controller.js'
import { createLinuxRslaveMountController } from './mount/rslave.js'
import { hashHomeDirectory } from './policy/fingerprint.js'
import type { QuarantineLedger } from './runtime/quarantine.js'

/** Summary returned after reconciling orphaned or quarantined containers for one Mixia home. */
export interface SandboxReconcileSummary {
    readonly cleaned: number
    readonly cleared_quarantine: number
    readonly remaining_quarantine: number
}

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
    readonly mount?: MountController
    readonly onLog?: LogSink
    readonly onReconciled?: (summary: SandboxReconcileSummary, reason: string) => void
}

/** Remove all orphaned containers and stale rslave mounts for this Mixia home. */
export async function reconcileHomeContainers(params: {
    docker: DockerClient
    dataDir: string
    quarantine: QuarantineLedger
    cleanupTimeoutMs: number
    mount?: MountController
    onLog?: LogSink
}): Promise<SandboxReconcileSummary> {
    const homeHash = hashHomeDirectory(resolve(params.dataDir))
    const listed = await params.docker.listByLabels(
        { [LABEL_MANAGED]: 'true', [LABEL_HOME_HASH]: homeHash },
        params.cleanupTimeoutMs,
    )
    let cleaned = 0
    for (const container of listed) {
        await params.docker.remove(container.id, true, params.cleanupTimeoutMs)
        params.quarantine.clearContainer(container.id)
        cleaned++
    }
    const mountCleaner =
        params.mount ??
        (process.platform === 'linux'
            ? createLinuxRslaveMountController({
                  dataDir: params.dataDir,
                  timeoutMs: params.cleanupTimeoutMs,
              })
            : undefined)
    if (mountCleaner) {
        await mountCleaner.reconcileHome(params.dataDir).catch(() => 0)
    }
    const existingIds = new Set(listed.map((item) => item.id))
    const staleEntries = params.quarantine.list().filter((entry) => !existingIds.has(entry.container_id))
    staleEntries.forEach((entry) => params.quarantine.clearContainer(entry.container_id))
    const cleared = staleEntries.length
    params.onLog?.({
        time: Date.now(),
        level: 'info',
        category: 'daemon',
        source: 'sandbox',
        message: 'Reconciled sandbox containers',
        data: { cleaned, cleared_quarantine: cleared },
    })
    return {
        cleaned,
        cleared_quarantine: cleared,
        remaining_quarantine: params.quarantine.list().length,
    }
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
                mount: options.mount,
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
