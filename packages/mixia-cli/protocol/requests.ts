import type { createApi } from '../api/index.js'
import { identify, decode, request, failure, type Id, type Message } from './messages.js'

/** Track asynchronous replies without blocking unrelated incoming requests. */
export function createReceiver(api: ReturnType<typeof createApi>, send: (message: Message) => void) {
    const pending = new Map<Id, Promise<void>>()

    /** Emit a successful response and substitute null for absent results. */
    function reply(id: Id, result: unknown) {
        send({ type: 'result', id, result: result ?? null })
    }

    /** Return a safe error with the best available request identifier. */
    function reject(id: Id | null, error: unknown) {
        send({ type: 'error', id, error: failure(error) })
    }

    /** Execute one request and reserve its ID until any pending reply settles. */
    function dispatch(key: Id, input: unknown) {
        const { method, params } = request(input)
        const result = api.dispatch(method, params)
        if (!(result instanceof Promise)) {
            return reply(key, result)
        }
        // Keep the input stream available for permission decisions during waits.
        const response = result
            .then(
                (value) => reply(key, value),
                (error) => reject(key, error),
            )
            .finally(() => pending.delete(key))
        pending.set(key, response)
    }

    /** Decode and route one line while isolating errors from later requests. */
    function receive(line: string) {
        let id: Id | null = null
        try {
            const input = decode(line)
            id = identify(input, pending)
            dispatch(id, input)
        } catch (error) {
            reject(id, error)
        }
    }
    return {
        receive,
        /** Wait for every outstanding reply before closing the output stream. */
        settle: () => Promise.all(pending.values()),
    }
}
