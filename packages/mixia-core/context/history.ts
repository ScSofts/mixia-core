import { createSummaryCache } from './compression/cache.js'
import { createStream, type Journal } from 'mixia-history'
import { messageSchema, type Message, type MessageList } from '../schema/message/index.js'
import { contains } from '../ability/catalog.js'
import { userMessage } from '../message/create.js'
import type { Turn } from '../contracts.js'

/** Validate structured messages and treat legacy strings as untrusted text. */
export function restoreTurns(history: readonly (Message | Turn)[]) {
    return history.map((item) =>
        'sender' in item ? messageSchema.parse(item) : userMessage(item.content, { type: 'runtime' }),
    )
}

/** Require every recorded grant whenever a message is read. */
export const visible = (m: Message, grants: readonly string[]) =>
    contains(grants, m.metadata?.required_abilities ?? [])

/**
 * Seed one task's stream with restored records followed by its pinned assignment.
 * Summaries and transient retrieval results stay outside the original stream.
 */
export function createConversation(
    tid: string,
    prior: MessageList,
    assignment: MessageList,
    journal?: Journal,
) {
    const stream = createStream(tid, messageSchema, journal)
    const messages: Message[] = []

    /** Publish a message to the active list after the stream accepts it. */
    function append(message: Message) {
        stream.append({ id: message.id, type: message.role, data: message })
        messages.push(message)
    }
    const summaries = createSummaryCache()
    prior.forEach(append)
    assignment.forEach(append)
    return {
        append,
        summaries,
        /** Restrict lookups to records accessible under the current grants. */
        reader: (grants: readonly string[]) => stream.reader((data) => visible(data, grants)),
        /** Return an independent copy of the original messages. */
        snapshot: () => structuredClone(messages),
        messages: messages as MessageList,
        pinned: new Set(assignment.map((m) => m.id)),
        state: { through: 0, requested: 0, round: 0 },
        transient: new Map<string, Message>(),
    }
}

/**
 * Owns the task's original records, pinned IDs and temporary recall payloads.
 * Through counts compacted records. Round and requested enforce the recall quota.
 */
export type Conversation = ReturnType<typeof createConversation>
