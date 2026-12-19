import { serveAgent } from 'mixia-core'
import { chatCompletions, openAI } from 'mixia-openai'
import { z } from 'zod'

const settings = z.strictObject({
    endpoint: z.url().optional(),
    apiKey: z.string().optional(),
    prices: z.strictObject({ input: z.number(), output: z.number() }).optional(),
})

/** Initialize one isolated agent with the credential for its selected endpoint only. */
serveAgent((value) => {
    const options = settings.parse(value)
    return options.endpoint ? chatCompletions(options) : openAI(options)
})
