import { stringify } from 'smol-toml'
import {
    contextDefaults,
    defaults,
    identifier,
    presets,
    retrievalDefaults,
    viewDefaults,
    type WorkerPreset,
} from 'mixia-core'
import { globalSchema, PROVIDER_ADAPTERS, workerSchema, type ProviderAdapterId } from './schema.js'

/** Share host defaults between missing settings in existing homes and newly generated files. */
export const hostDefaults = {
    workspace: 'default',
    model: 'gpt-4.1-mini',
    persist: true,
    provider: { adapter: PROVIDER_ADAPTERS[0] as ProviderAdapterId },
} as const

/** Omit the inherited model and keep private instructions in the worker's separate SOUL.md. */
function workerSettings({ id, name, description, skills, supported_abilities, system_prompt }: WorkerPreset) {
    const settings = workerSchema.parse({ name, description, skills, supported_abilities })
    return { id: identifier.parse(id), toml: stringify(settings), instructions: system_prompt }
}

/**
 * Prepare validated root and worker TOML for a new home without reading environment variables.
 * Unlimited runtime budgets are omitted because explicit TOML budgets must be finite.
 * Worker IDs select their directories and each worker inherits the selected model at load time.
 */
export function initialConfiguration() {
    const limits = Object.fromEntries(Object.entries(defaults).filter(([, value]) => Number.isFinite(value)))
    const settings = globalSchema.parse({
        ...hostDefaults,
        skills: [],
        limits,
        context: { compression: contextDefaults, retrieval: retrievalDefaults, view: viewDefaults },
    })
    return { toml: stringify(settings), workers: presets(hostDefaults.model).map(workerSettings) }
}
