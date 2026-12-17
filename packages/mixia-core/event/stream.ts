import { on, EventEmitter } from 'node:events'
import type { Deliverable } from '../contracts.js'

/**
 * Carries operational activity and optional submitted results to subscribers.
 * Time is a Unix timestamp in milliseconds. Never include private prompts,
 * raw tool outputs or error text in this channel.
 */
export interface RuntimeEvent {
    type: string
    time: number
    tid?: string
    kernel_tid?: string
    parent_tid?: string
    request_id?: string
    error_code?: string
    workspace_id?: string
    name?: string
    path?: string
    target?: string
    abilities?: readonly string[]
    deliverable?: Deliverable
}

/** Accept a runtime event before the stream assigns its timestamp. */
export type Publish = (event: Omit<RuntimeEvent, 'time'>) => void

/** Create a private event channel for one runtime. */
export function createEvents() {
    const emitter = new EventEmitter()

    /** Timestamp and copy an event before notifying subscribers. */
    const publish: Publish = (event) => emitter.emit('event', structuredClone({ ...event, time: Date.now() }))

    /** Yield future events until the consumer stops or its signal is aborted. */
    async function* stream(signal?: AbortSignal): AsyncGenerator<RuntimeEvent> {
        for await (const [event] of on(emitter, 'event', { signal })) {
            yield event
        }
    }
    return { publish, stream }
}
