import {
    createRuntime,
    defaults,
    processAgents,
    type AbilityPack,
    type ExecutionLifecycleHooks,
    type LogSink,
    type Storage,
} from 'mixia-core'
import type { Configuration } from 'mixia-config'
import { filesystem, verification } from 'mixia-fs'
import { sharing } from 'mixia-share'
import { globalSettings } from 'mixia-config'

/** Default compiled kernel process entry point for isolated kernel agent loops. */
export const kernelEntry = new URL('./kernel.js', import.meta.url)

/** Default compiled worker process entry point for reusable pooled worker loops. */
export const workerEntry = new URL('./worker.js', import.meta.url)

/** Optional overrides for kernel/worker entry modules, execution hooks and extra packs when embedding. */
export interface ServerOptions {
    kernel?: URL
    worker?: URL
    execution?: ExecutionLifecycleHooks
    packs?: readonly AbilityPack[]
    onStorage?: (storage: Storage) => void
    onLog?: LogSink
}

/** Construct the configured runtime, adopt existing workspaces and register trusted packs. */
export async function createServer(config: Configuration, options: ServerOptions = {}) {
    const agents = processAgents({
        kernel: options.kernel ?? kernelEntry,
        worker: options.worker ?? workerEntry,
        settings: config.providerBundle,
        deadlineMs: config.limits.agentMs ?? defaults.agentMs,
    })
    const runtime = await createRuntime({
        directory: config.paths.workspaces,
        persist: config.persist,
        context: config.context,
        historyDirectory: config.paths.history,
        model: config.model,
        modelProfiles: config.models,
        processAgents: agents,
        kernel: config.kernel,
        workspaceModel: config.workspaceModel,
        workers: config.workers,
        skills: config.skills,
        limits: config.limits,
        generation: config.generation,
        execution: options.execution,
        onLog: options.onLog,
    })
    options.onStorage?.(runtime.storage)
    for (const id of config.workspaces) {
        await runtime.storage.adopt(id)
    }
    runtime.catalog.register(filesystem(runtime.storage, config.context?.view))
    runtime.catalog.register(sharing(runtime.storage))
    runtime.catalog.register(verification(runtime.storage))
    runtime.catalog.register(globalSettings(config))
    options.packs?.forEach((pack) => runtime.catalog.register(pack))

    return runtime
}
