import type { DockerClient } from 'mixia-sandbox'
import { loadDaemonConfig, type DaemonConfigOverrides, type LoadedDaemonConfig } from './config/load.js'
import { createGateway, type DaemonGateway } from './gateway/http.js'
import { defaultCoreEntry } from './init/home.js'
import { createLogStore, type DaemonLogger } from './logging/store.js'
import type { Reconciler } from './supervisor/reconcile.js'
import { createRecoveryStore, type RecoveryStore } from './supervisor/recovery.js'
import { createDaemonSandboxController } from './supervisor/sandbox.js'
import { createSupervisor, type Supervisor } from './supervisor/supervisor.js'
import { createVersionRegistry, type VersionRegistry } from './versions/registry.js'

/** Configures a programmatic mixia-daemon instance. */
export interface CreateDaemonOptions extends DaemonConfigOverrides {
    directory: string
    reconcilers?: Reconciler[]
    baseEnv?: NodeJS.ProcessEnv
    kernelEntry?: URL
    workerEntry?: URL
    dockerClient?: DockerClient
}

/** Complete running or stoppable mixia-daemon instance combining supervisor and HTTP/WS gateway. */
export interface MixiaDaemon {
    readonly config: LoadedDaemonConfig
    readonly logger: DaemonLogger
    readonly registry: VersionRegistry
    readonly recovery: RecoveryStore
    readonly supervisor: Supervisor
    readonly gateway: DaemonGateway
    /** Start the supervised mixia-cli process and bind the HTTP/WebSocket gateway. */
    start(): Promise<{ host: string; port: number; protocol: 'http' | 'https'; url: string }>
    /** Gracefully close the gateway and drain the supervised mixia-cli process. */
    close(drainTimeoutMs?: number): Promise<void>
}

/**
 * Construct a complete mixia-daemon instance wiring configuration, version registry,
 * recovery store, process supervisor and authenticated HTTP/WebSocket gateway.
 */
export async function createDaemon(options: CreateDaemonOptions): Promise<MixiaDaemon> {
    const config = await loadDaemonConfig(options.directory, options)
    const logger = createLogStore(config.paths.logsDir, config.logging)
    const registry = await createVersionRegistry(
        config.paths.versionsFile,
        config.coreEntry ?? defaultCoreEntry(),
    )
    const recovery = await createRecoveryStore(config.paths.stateFile)

    const gatewayRef: { current?: DaemonGateway } = {}
    const supervisorRef: { current?: Supervisor } = {}
    const sandbox = createDaemonSandboxController({
        config: config.sandbox,
        dataDir: config.paths.root,
        docker: options.dockerClient,
        logger,
        /** Publish a daemon.event notification when a container teardown fails and quarantines. */
        onQuarantine: (entry) => {
            gatewayRef.current?.hub.publishDaemon({
                type: 'sandbox_quarantined',
                time: Date.now(),
                state: supervisorRef.current?.status().state ?? 'ready',
                reason: entry.reason,
                quarantine: entry,
            })
        },
        /** Publish a daemon.event notification after orphan container reconciliation runs. */
        onReconciled: (summary, reason) => {
            gatewayRef.current?.hub.publishDaemon({
                type: 'sandbox_reconciled',
                time: Date.now(),
                state: supervisorRef.current?.status().state ?? 'reconciling',
                reason,
                cleaned: summary.cleaned,
            })
        },
    })
    const supervisor = createSupervisor({
        dataDir: config.paths.root,
        config: config.supervisor,
        registry,
        recovery,
        reconcilers: options.reconcilers,
        baseEnv: options.baseEnv,
        kernelEntry: options.kernelEntry,
        workerEntry: options.workerEntry,
        sandbox,
        logger,
        observers: {
            /** Broadcast daemon lifecycle events to subscribed WebSocket clients. */
            onDaemonEvent: (event) => gatewayRef.current?.hub.publishDaemon(event),
            /** Broadcast runtime events forwarded from mixia-cli to WebSocket clients. */
            onRuntimeEvent: (event) => gatewayRef.current?.hub.publishRuntime(event),
        },
    })
    supervisorRef.current = supervisor

    const gateway = await createGateway({
        network: config.network,
        token: config.token,
        supervisor,
        registry,
        recovery,
        logger,
    })
    gatewayRef.current = gateway

    /** Start core supervision first, then expose the authenticated client gateway. */
    async function start() {
        logger.daemon('info', 'daemon', 'Starting mixia-daemon', { data: { home: config.paths.root } })
        await supervisor.start()
        try {
            const bound = await gateway.start()
            logger.daemon('info', 'daemon', 'Daemon gateway ready', { data: { url: bound.url } })
            return bound
        } catch (error) {
            logger.daemon('error', 'daemon', 'Daemon gateway failed to start', {
                code: 'INTERNAL',
                data: { error: error instanceof Error ? error.message : String(error) },
            })
            await supervisor.stop()
            await logger.flush()
            throw error
        }
    }

    /** Stop admission and drain core together so pending task.wait requests can settle. */
    async function close(drainTimeoutMs?: number) {
        logger.daemon('info', 'daemon', 'Stopping mixia-daemon')
        await Promise.all([gateway.close(), supervisor.stop(drainTimeoutMs)])
        await logger.flush()
    }

    return {
        config,
        logger,
        registry,
        recovery,
        supervisor,
        gateway,
        start,
        close,
    }
}
