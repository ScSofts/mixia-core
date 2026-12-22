import type { Args, ContextOptions, ModelProfile, ReasoningEffort } from 'mixia-core'
import type { ModelEntryConfig, ProviderBundle } from '../settings/schema.js'
import { valid } from './files.js'

type ProviderConfig = ProviderBundle['provider']

/** Merge an optional top-level reasoning effort into generation parameters. */
export function mergeGeneration(generation?: Args, reasoning_effort?: ReasoningEffort): Args {
    if (reasoning_effort === undefined) {
        return { ...(generation ?? {}) }
    }
    return { ...(generation ?? {}), reasoning_effort }
}

/** Combine one model entry's transport overrides with the top-level provider defaults. */
function inheritProvider(base: ProviderConfig, entry: ModelEntryConfig): ProviderConfig {
    const endpoint = entry.endpoint ?? base.endpoint
    const api_key = entry.api_key ?? base.api_key
    const prices = entry.prices ?? base.prices
    return {
        adapter: entry.adapter ?? base.adapter,
        ...(endpoint !== undefined ? { endpoint } : {}),
        ...(api_key !== undefined ? { api_key } : {}),
        ...(prices !== undefined ? { prices } : {}),
    }
}

/** Resolve one `[models.<id>]` entry into its public profile and private provider route. */
function resolveEntry(
    id: string,
    entry: ModelEntryConfig,
    baseProvider: ProviderConfig,
    context?: ContextOptions,
) {
    const window = entry.context_window ?? context?.window
    const reserve = entry.reserve_tokens ?? context?.reserve
    if (entry.reserve_tokens !== undefined) {
        valid(
            window !== undefined,
            'models.' + id + '.reserve_tokens requires context_window or context.window',
        )
    }
    if (window !== undefined && reserve !== undefined) {
        valid(window > reserve, 'models.' + id + ' context_window must exceed reserve_tokens')
    }
    const wireModel = entry.model ?? id
    const effort =
        entry.reasoning_effort ?? (entry.generation?.reasoning_effort as ReasoningEffort | undefined)
    const generation = mergeGeneration(entry.generation, entry.reasoning_effort)
    const profile: ModelProfile = {
        id,
        model: wireModel,
        ...(entry.context_window !== undefined ? { context_window: entry.context_window } : {}),
        ...(entry.reserve_tokens !== undefined ? { reserve_tokens: entry.reserve_tokens } : {}),
        ...(effort !== undefined ? { reasoning_effort: effort } : {}),
        ...(Object.keys(generation).length > 0 ? { generation } : {}),
    }
    const route = { model: wireModel, provider: inheritProvider(baseProvider, entry) }
    return { profile, route }
}

/** Build a fallback profile for the default model when `[models]` omits it. */
function fallbackProfile(id: string, generation: Args, context?: ContextOptions): ModelProfile {
    const effort = generation.reasoning_effort as ReasoningEffort | undefined
    return {
        id,
        model: id,
        ...(context?.window !== undefined ? { context_window: context.window } : {}),
        ...(context?.reserve !== undefined ? { reserve_tokens: context.reserve } : {}),
        ...(effort !== undefined ? { reasoning_effort: effort } : {}),
    }
}

/**
 * Resolve all configured `[models.<id>]` profiles into non-sensitive public metadata
 * and a private host-only routing table, while detecting whether any model carries an API key.
 */
export function resolveModels(
    defaultModel: string,
    provider: ProviderConfig,
    generation: Args,
    entries?: Record<string, ModelEntryConfig>,
    context?: ContextOptions,
) {
    const profiles: Record<string, ModelProfile> = {}
    const routes: ProviderBundle['models'] = {}
    let hasApiKey = Boolean(provider.api_key)

    for (const [id, entry] of Object.entries(entries ?? {})) {
        hasApiKey = hasApiKey || Boolean(entry.api_key)
        const resolved = resolveEntry(id, entry, provider, context)
        profiles[id] = resolved.profile
        routes[id] = resolved.route
    }

    if (!(defaultModel in profiles)) {
        profiles[defaultModel] = fallbackProfile(defaultModel, generation, context)
        routes[defaultModel] = { model: defaultModel, provider }
    }

    const providerBundle: ProviderBundle = { provider, models: routes }
    return { models: profiles, providerBundle, hasApiKey }
}
