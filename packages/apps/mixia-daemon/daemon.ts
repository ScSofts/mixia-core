import { loadDaemonConfig, type DaemonConfigOverrides, type LoadedDaemonConfig } from './config/load.js'
import { createGateway, type DaemonGateway } from './gateway/http.js'
import { defaultCoreEntry } from './init/home.js'
import type { Reconciler } from './supervisor/reconcile.js'
import { createRecoveryStore, type RecoveryStore } from './supervisor/recovery.js'
import { createSupervisor, type Supervisor } from './supervisor/supervisor.js'
import { createVersionRegistry, type VersionRegistry } from './versions/registry.js'

/** Configures a programmatic mixia-daemon instance. */
export interface CreateDaemonOptions extends DaemonConfigOverrides {
    directory: string
    reconcilers?: Reconciler[]
    baseEnv?: NodeJS.ProcessEnv
    kernelEntry?: URL
    workerEntry?: URL
}

/** Complete running or stoppable mixia-daemon instance combining supervisor and HTTP/WS gateway. */
export interface MixiaDaemon {
    readonly config: LoadedDaemonConfig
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
    const registry = await createVersionRegistry(
        config.paths.versionsFile,
        config.coreEntry ?? defaultCoreEntry(),
    )
    const recovery = await createRecoveryStore(config.paths.stateFile)

    const gatewayRef: { current?: DaemonGateway } = {}
    const supervisor = createSupervisor({
        dataDir: config.paths.root,
        config: config.supervisor,
        registry,
        recovery,
        reconcilers: options.reconcilers,
        baseEnv: options.baseEnv,
        kernelEntry: options.kernelEntry,
        workerEntry: options.workerEntry,
        observers: {
            /** Broadcast daemon lifecycle events to subscribed WebSocket clients. */
            onDaemonEvent: (event) => gatewayRef.current?.hub.publishDaemon(event),
            /** Broadcast runtime events forwarded from mixia-cli to WebSocket clients. */
            onRuntimeEvent: (event) => gatewayRef.current?.hub.publishRuntime(event),
        },
    })

    const gateway = await createGateway({
        network: config.network,
        token: config.token,
        supervisor,
        registry,
        recovery,
    })
    gatewayRef.current = gateway

    /** Start core supervision first, then expose the authenticated client gateway. */
    async function start() {
        await supervisor.start()
        try {
            return await gateway.start()
        } catch (error) {
            await supervisor.stop()
            throw error
        }
    }

    /** Stop admission and drain core together so pending task.wait requests can settle. */
    async function close(drainTimeoutMs?: number) {
        await Promise.all([gateway.close(), supervisor.stop(drainTimeoutMs)])
    }

    return {
        config,
        registry,
        recovery,
        supervisor,
        gateway,
        start,
        close,
    }
}
