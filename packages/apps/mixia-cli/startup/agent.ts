import { serveAgent } from 'mixia-core'
import { chatCompletions, openAI, providerSettings } from 'mixia-openai'

/** Initialize one isolated agent with the credential for its selected endpoint only. */
serveAgent((value) => {
    const options = providerSettings(value)
    return options.endpoint ? chatCompletions(options) : openAI(options)
})
