import { adapter } from './provider/adapter.js'
import type { ProviderOptions } from './provider/options.js'
import type { Model } from 'mixia-core'

/** Expose the common provider configuration contract for both model factories. */
export type { ProviderOptions }

/** Expose configuration validation for hosts that defer provider construction. */
export { providerSettings } from './provider/options.js'

/** Build a Responses provider using explicit settings or the OpenAI environment key. */
export function openAI(options: ProviderOptions = {}): Model {
    return adapter({ apiKey: process.env.OPENAI_API_KEY, ...options }, false)
}

/** Build a Chat Completions provider using only the supplied credentials. */
export function chatCompletions(options: ProviderOptions): Model {
    return adapter(options, true)
}
