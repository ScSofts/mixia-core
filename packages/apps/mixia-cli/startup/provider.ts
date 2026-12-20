import { validate } from 'mixia-core'
import { providerSchema } from 'mixia-config'
import { chatCompletions, openAI } from 'mixia-openai'

const adapters = { 'openai-responses': openAI, 'chat-completions': chatCompletions }

/** Validate serializable provider settings and construct one isolated model adapter. */
export function createProviderModel(value: unknown) {
    const { adapter, api_key, ...options } = validate(providerSchema, value, 'provider', 'CONFIG')
    return adapters[adapter]({ ...options, apiKey: api_key })
}
