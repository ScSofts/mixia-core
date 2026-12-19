import { createRuntime, defaults, processAgents } from 'mixia-core'
import type { Configuration } from 'mixia-config'
import { filesystem, verification } from 'mixia-fs'
import { sharing } from 'mixia-share'
import { globalSettings } from 'mixia-config'
import { providerSettings } from 'mixia-openai'
import { readEnvironment } from './arguments.js'

/** Construct the configured runtime, adopt existing workspaces and register trusted packs. */
export async function createServer(config: Configuration) {
    const { prices, apiKey } = readEnvironment()
    const agentFactory = processAgents(
        new URL('./agent.js', import.meta.url),
        providerSettings({
            endpoint: config.endpoint,
            apiKey: config.endpoint ? apiKey : process.env.OPENAI_API_KEY,
            prices,
        }),
        config.limits.agentMs ?? defaults.agentMs,
    )
    const runtime = await createRuntime({
        directory: config.paths.workspaces,
        persist: config.persist,
        context: config.context,
        historyDirectory: config.paths.history,
        model: config.model,
        agentFactory,
        kernel: config.kernel,
        workspaceModel: config.workspaceModel,
        workers: config.workers,
        skills: config.skills,
        limits: config.limits,
        generation: config.generation,
    })
    for (const id of config.workspaces) {
        await runtime.storage.adopt(id)
    }
    runtime.catalog.register(filesystem(runtime.storage, config.context?.view))
    runtime.catalog.register(sharing(runtime.storage))
    runtime.catalog.register(verification(runtime.storage))
    runtime.catalog.register(globalSettings(config))

    return runtime
}
