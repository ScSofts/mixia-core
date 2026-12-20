import { validate, type Model } from 'mixia-core'
import { providerSchema, type ProviderAdapterId } from 'mixia-config'
import { openAIAdapters, type ProviderOptions } from 'mixia-openai'

/** Exhaustively verified registry mapping every configured provider adapter ID to its factory. */
export const providerAdapters: Readonly<Record<ProviderAdapterId, (options: ProviderOptions) => Model>> =
    openAIAdapters

/** Validate serializable provider settings and construct one isolated model adapter. */
export function createProviderModel(value: unknown) {
    const { adapter, api_key, ...options } = validate(providerSchema, value, 'provider', 'CONFIG')
    return providerAdapters[adapter]({ ...options, apiKey: api_key })
}
