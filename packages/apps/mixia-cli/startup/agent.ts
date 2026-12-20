import { serveAgent, validate } from 'mixia-core'
import { providerSchema } from 'mixia-config'
import { chatCompletions, openAI } from 'mixia-openai'

const adapters = { 'openai-responses': openAI, 'chat-completions': chatCompletions }

/** Initialize one isolated agent with the credential for its selected endpoint only. */
serveAgent((value) => {
    const { adapter, api_key, ...options } = validate(providerSchema, value, 'provider', 'CONFIG')
    return adapters[adapter]({ ...options, apiKey: api_key })
})
