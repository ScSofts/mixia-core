import { validate, type Model } from 'mixia-core'
import {
    providerBundleSchema,
    providerSchema,
    type ProviderAdapterId,
    type ProviderBundle,
} from 'mixia-config'
import { openAIAdapters, type ProviderOptions } from 'mixia-openai'

/** Exhaustively verified registry mapping every configured provider adapter ID to its factory. */
export const providerAdapters: Readonly<Record<ProviderAdapterId, (options: ProviderOptions) => Model>> =
    openAIAdapters

/** Instantiate one isolated model adapter from validated provider transport settings. */
function buildAdapter(config: ProviderBundle['provider']): Model {
    const { adapter, api_key, ...options } = config
    return providerAdapters[adapter]({ ...options, apiKey: api_key })
}

/** Route each request by profile ID to its resolved wire model name and cached provider adapter. */
function createProviderRouter(bundle: ProviderBundle): Model {
    const cache = new Map<string, Model>()

    /** Lazily instantiate and reuse one provider adapter per profile key. */
    function resolve(key: string, config: ProviderBundle['provider']): Model {
        const existing = cache.get(key)
        if (existing) {
            return existing
        }
        const created = buildAdapter(config)
        cache.set(key, created)
        return created
    }

    /** Translate profile IDs to their wire model names before invoking the matched adapter. */
    return (request) => {
        const entry = bundle.models[request.model]
        if (!entry) {
            return resolve('*', bundle.provider)(request)
        }
        return resolve(request.model, entry.provider)({ ...request, model: entry.model })
    }
}

/**
 * Validate serializable provider settings (either a single `[provider]` block or a
 * multi-model provider bundle) and construct an isolated model router.
 */
export function createProviderModel(value: unknown): Model {
    const bundle = providerBundleSchema.safeParse(value)
    if (bundle.success) {
        return createProviderRouter(bundle.data)
    }
    return buildAdapter(validate(providerSchema, value, 'provider', 'CONFIG'))
}
