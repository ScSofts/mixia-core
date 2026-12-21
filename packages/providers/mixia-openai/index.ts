import { adapter } from './provider/adapter.js'
import type { ProviderOptions } from './provider/options.js'
import type { Model } from 'mixia-core'

/** Expose the common provider configuration contract for both model factories. */
export type { ProviderOptions }

/** Expose configuration validation for hosts that defer provider construction. */
export { providerSettings } from './provider/options.js'

/** Build a Responses provider using only the supplied credentials. */
export function openAI(options: ProviderOptions = {}): Model {
    return adapter(options, false)
}

/** Build an OpenAI Completions provider using only the supplied credentials. */
export function openAICompletions(options: ProviderOptions): Model {
    return adapter(options, true)
}

/** Map OpenAI-compatible adapter IDs to their corresponding model factory functions. */
export const openAIAdapters = {
    'openai-responses': openAI,
    'openai-completions': openAICompletions,
} as const
