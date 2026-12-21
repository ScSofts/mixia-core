import type { AbilityPack, ExecutionLifecycleHooks, Storage } from 'mixia-core'
import {
    createDockerCliClient,
    createQuarantineLedger,
    createSandboxManager,
    createSandboxPack,
    createSandboxReconciler,
    reconcileHomeContainers,
    type DockerClient,
    type QuarantineEntry,
    type SandboxConfig,
    type SandboxManager,
    type SandboxReconcileSummary,
    type SandboxStatusSnapshot,
} from 'mixia-sandbox'
import type { DaemonLogger } from '../logging/store.js'
import type { Reconciler } from './reconcile.js'

/** Binding returned when a direct core runtime attaches to the daemon sandbox controller. */
export interface SandboxRuntimeBinding {
    readonly execution: ExecutionLifecycleHooks
    readonly packs: readonly AbilityPack[]
    /** Detach this runtime manager reference after teardown completes. */
    detach(): void
}

/** Configures the daemon-owned Docker sandbox controller and reconciler. */
export interface DaemonSandboxOptions {
    readonly config: SandboxConfig
    readonly dataDir: string
    readonly docker?: DockerClient
    readonly logger?: DaemonLogger
    readonly onQuarantine?: (entry: QuarantineEntry) => void
    readonly onReconciled?: (summary: SandboxReconcileSummary, reason: string) => void
}

/**
 * Own the shared Docker client, quarantine ledger, pre-spawn orphan reconciler and
 * active SandboxManager binding across core restarts inside mixia-daemon.
 */
export function createDaemonSandboxController(options: DaemonSandboxOptions) {
    const docker = options.docker ?? createDockerCliClient(options.config.docker_bin)
    const quarantine = createQuarantineLedger(options.onQuarantine)
    let activeManager: SandboxManager | undefined

    const reconciler: Reconciler = createSandboxReconciler({
        config: options.config,
        docker,
        quarantine,
        onLog: options.logger?.write,
        onReconciled: options.onReconciled,
    })

    /** Create and bind a SandboxManager for one newly launched direct mixia-core runtime. */
    function attachRuntime(getStorage: () => Storage): SandboxRuntimeBinding {
        const manager = createSandboxManager({
            config: options.config,
            dataDir: options.dataDir,
            storage: getStorage,
            docker,
            quarantine,
            onLog: options.logger?.write,
        })
        activeManager = manager
        const packs = options.config.enabled ? [createSandboxPack(manager)] : []
        return {
            execution: manager.lifecycleHooks,
            packs,
            /** Release the active manager pointer once the direct runtime has closed. */
            detach: () => {
                if (activeManager === manager) {
                    activeManager = undefined
                }
            },
        }
    }

    /** Return non-sensitive sandbox operational status even while core is starting or stopped. */
    function status(): SandboxStatusSnapshot {
        if (activeManager) {
            return activeManager.status()
        }
        const quarantined = quarantine.list()
        return {
            enabled: options.config.enabled,
            healthy: quarantined.length === 0,
            active_containers: 0,
            quarantined_count: quarantined.length,
            containers: [],
            quarantined,
        }
    }

    /** Reconcile orphaned containers and clear resolved quarantine entries on operator request. */
    async function reconcile(reason = 'manual'): Promise<SandboxReconcileSummary> {
        if (!options.config.enabled) {
            return {
                cleaned: 0,
                cleared_quarantine: quarantine.clearAll(),
                remaining_quarantine: 0,
            }
        }
        await docker.ping()
        const summary = await reconcileHomeContainers({
            docker,
            dataDir: options.dataDir,
            quarantine,
            cleanupTimeoutMs: options.config.cleanup_timeout_ms,
            onLog: options.logger?.write,
        })
        options.onReconciled?.(summary, reason)
        return summary
    }

    return { reconciler, attachRuntime, status, reconcile }
}

/** Exposes daemon-owned sandbox binding, status and reconciliation to supervisor and gateway. */
export type DaemonSandboxController = ReturnType<typeof createDaemonSandboxController>
