import type { Settings } from '../runtime/options.js'
import { tokenCounter } from './budget.js'
import type { State } from '../task/state.js'
import type { ContextOptions, CompactOptions, CompactResult } from '../schema/context.js'
import {
    listContextSchema,
    readContextSchema,
    retrievalDefaults,
    searchContextSchema,
} from '../schema/context.js'
import { check } from '../common.js'
import type { HistoryReader } from 'mixia-history'
import type { Message } from '../contracts.js'

/** Computes a bounded view and returns only aggregate measurements to the caller. */
export type Compact = (task: State, options?: CompactOptions) => CompactResult

/** Bind recall to one task's current grants and per-round quota. */
export function readerFor(
    s: State,
    settings: ContextOptions = {},
    guard: () => void = () => undefined,
): HistoryReader<Message> {
    const policy = settings.retrieval

    /** Check the operation lifetime and consume one recall request. */
    function reader() {
        guard()
        check(policy?.enabled ?? retrievalDefaults.enabled, 'Recall disabled', 'DENIED')
        const { state } = s.history
        if (state.round !== s.task.rounds) {
            state.round = s.task.rounds
            state.requested = 0
        }
        check(
            ++state.requested <= (policy?.max_requests ?? retrievalDefaults.max_requests),
            'Recall limit reached',
            'LIMIT',
        )
        return s.history.reader(s.task.abilities)
    }
    return {
        /** Resolve an accessible record by ID. */
        read: (id) => reader().read(id),
        /** Page through the task's visible history. */
        query: (q) => reader().query(q),
        /** Match literal text within the same authorized stream. */
        search: (q) => reader().search(q),
    }
}

/**
 * Return serialized content by UTF-16 offset without splitting surrogate pairs.
 * The cursor is null at the end. The result inherits the record's required grants.
 */
function readPage(
    s: State,
    reader: HistoryReader<Message>,
    input: unknown,
    limit: number,
    count: (text: string) => number,
) {
    const args = readContextSchema.parse(input)
    const id = args.message_id ?? s.history.messages[s.history.state.through - 1]?.id
    check(id, 'Specify message_id or compact history first')
    const record = reader.read(id)
    check(record, 'Message unavailable', 'NOT_FOUND')
    s.resultGrants = [...(record.data.metadata?.required_abilities ?? [])]
    const text = JSON.stringify(record.data.content)
    const offset = args.offset ?? 0
    check(offset <= text.length && !/[\uDC00-\uDFFF]/.test(text[offset] ?? ''), 'Invalid cursor')
    let end = Math.min(text.length, offset + (args.limit ?? 8192))

    /** Estimate the page size after JSON string escaping. */
    const cost = (at: number) => count(JSON.stringify(text.slice(offset, at)))
    while (end > offset && cost(end) > limit) {
        end = offset + Math.floor((end - offset) / 2)
    }
    if (/[\uDC00-\uDFFF]/.test(text[end] ?? '')) {
        end--
    }
    check(end > offset || offset === text.length, 'Increase read limit')
    return {
        message_id: id,
        role: record.data.role,
        content: text.slice(offset, end),
        next: end === text.length ? null : end,
    }
}

/** Return a single content page or a list of matching IDs, positions and roles. */
export function recall(s: State, name: string, input: unknown, options: Settings) {
    const settings = options.context ?? {}
    const reader = readerFor(s, settings)
    const limit = settings.retrieval?.max_tokens ?? retrievalDefaults.max_tokens
    if (name === 'context-read') {
        return readPage(s, reader, input, limit, tokenCounter(options, s.model))
    }
    const page =
        name === 'context-search'
            ? reader.search(searchContextSchema.parse(input))
            : reader.query(listContextSchema.parse(input))
    return {
        next: page.next,
        records: page.records.map((r) => ({ id: r.id, sequence: r.sequence, role: r.type })),
    }
}
