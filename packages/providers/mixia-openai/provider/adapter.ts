import { providerMessages } from './messages.js'
import {
    check,
    errorText,
    inferenceSchema,
    nonempty,
    reasoningEffortSchema,
    runtimeError,
    validate,
    type Args,
    type Model,
    type Response,
} from 'mixia-core'
import { optionsSchema, type ProviderOptions } from './options.js'
import { readReply, decodeAll } from './response.js'
import { describeTools } from './request.js'

const RETRYABLE_HTTP = new Set([429, 502, 503, 504])
const MAX_ATTEMPTS = 3

/** Extract a concise diagnostic string including nested transport causes without leaking secrets. */
function transportDetail(error: unknown): string {
    const base = errorText(error)
    const cause = error instanceof Error ? error.cause : undefined
    if (!cause) {
        return base
    }
    return `${base} (${errorText(cause)})`
}

/** Sleep for a bounded backoff interval while remaining immediately cancellable via AbortSignal. */
function waitBackoff(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
        return Promise.reject(signal.reason ?? runtimeError('CANCELLED', 'Cancelled'))
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        /** Abort backoff immediately when the task cancels. */
        function onAbort() {
            clearTimeout(timer)
            reject(signal.reason ?? runtimeError('CANCELLED', 'Cancelled'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

/** Execute one HTTP POST attempt, returning the Response or throwing a PROVIDER/abort error. */
async function postAttempt(
    transport: typeof fetch,
    endpoint: string,
    signal: AbortSignal,
    apiKey: string | undefined,
    body: string,
) {
    try {
        return await transport(endpoint, {
            method: 'POST',
            signal,
            headers: {
                'Content-Type': 'application/json',
                ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
            },
            body,
        })
    } catch (error) {
        if (signal.aborted) {
            throw error
        }
        throw runtimeError('PROVIDER', 'Provider request failed: ' + transportDetail(error))
    }
}

/** Send one HTTP POST to the provider endpoint with bounded retries on transient network or 5xx/429 errors. */
async function postProvider(
    transport: typeof fetch,
    endpoint: string,
    signal: AbortSignal,
    apiKey: string | undefined,
    body: string,
    attempt = 1,
): Promise<globalThis.Response> {
    try {
        const response = await postAttempt(transport, endpoint, signal, apiKey, body)
        if (response.ok || !RETRYABLE_HTTP.has(response.status) || attempt >= MAX_ATTEMPTS) {
            return response
        }
    } catch (error) {
        if (signal.aborted || attempt >= MAX_ATTEMPTS) {
            throw error
        }
    }
    await waitBackoff(500 * attempt, signal)
    return postProvider(transport, endpoint, signal, apiKey, body, attempt + 1)
}

/** Translate provider-neutral generation options into wire fields for Responses or Completions APIs. */
function wireGeneration(generation: Args, chat: boolean): Args {
    const { reasoning_effort: effort, ...rest } = generation
    if (effort === undefined) {
        return rest
    }
    const level = validate(reasoningEffortSchema, effort, 'reasoning_effort', 'CONFIG')
    if (chat) {
        return { ...rest, reasoning_effort: level }
    }
    return { ...rest, reasoning: { effort: level } }
}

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
        const response = await postProvider(
            options.fetch ?? fetch,
            endpoint,
            signal,
            options.apiKey,
            JSON.stringify({
                ...wireGeneration(generation, chat),
                model,
                tools: definitions,
                parallel_tool_calls: false,
                ...(chat ? { messages } : { input: messages, store: false }),
            }),
        )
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
