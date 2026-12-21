import { providerMessages } from './messages.js'
import { check, inferenceSchema, nonempty, validate, type Model, type Response } from 'mixia-core'
import { optionsSchema, type ProviderOptions } from './options.js'
import { readReply, decodeAll } from './response.js'
import { describeTools } from './request.js'

// Replay normalized turns without provider-side conversation state. Each response
/** Bind validated transport settings to a provider-neutral model function. */
export function adapter(input: ProviderOptions, chat: boolean): Model {
    const options = validate(optionsSchema, input, 'provider options', 'CONFIG')

    /** Send one cancellable inference and normalize its decision and measured usage. */
    return async (request) => {
        const {
            model,
            messages: history,
            tools,
            signal,
            generation,
        } = validate(inferenceSchema, request, 'model request')

        const { names, definitions } = describeTools(tools, chat)
        const messages = providerMessages(history, chat, names)
        const endpoint =
            options.endpoint ?? 'https://api.openai.com/v1/' + (chat ? 'chat/completions' : 'responses')
        if (!options.endpoint && !options.fetch) {
            check(options.apiKey, 'The default provider endpoint requires an API key', 'PROVIDER')
        }
        const response = await (options.fetch ?? fetch)(endpoint, {
            method: 'POST',
            signal,
            headers: {
                'Content-Type': 'application/json',
                ...(options.apiKey ? { Authorization: 'Bearer ' + options.apiKey } : {}),
            },
            body: JSON.stringify({
                ...generation,
                model,
                tools: definitions,
                parallel_tool_calls: false,
                ...(chat ? { messages } : { input: messages, store: false }),
            }),
        })
        check(response.ok, 'Provider HTTP ' + response.status, 'PROVIDER')
        const { fns, text, usage: reported } = readReply(await response.json(), chat)
        const usage = reported ?? {}
        const input = usage.input_tokens ?? usage.prompt_tokens ?? 0
        const output = usage.output_tokens ?? usage.completion_tokens ?? 0
        const price = options.prices
        const cost = price ? (input * price.input + output * price.output) / 1e6 : 0
        const result: Response =
            fns.length > 0
                ? decodeAll(fns, names)
                : { content: validate(nonempty, text, 'assistant text', 'PROVIDER') }
        return { ...result, usage: { tokens: usage.total_tokens ?? input + output, cost } }
    }
}
