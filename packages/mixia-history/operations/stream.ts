import { z } from 'zod'
import { recordSchema, type HistoryRecord, type HistoryWriter, type Journal } from '../contracts.js'
import { createReader } from './query.js'

/**
 * Open a typed stream, optionally rebuilding its indexes from a journal.
 * Every stored entry must match the stream name and contiguous sequence.
 * Callers receive independent snapshots and may restrict visibility per reader.
 */
export function createStream<T>(name: string, data: z.ZodType<T>, journal?: Journal) {
    const stream = z.string().min(1).parse(name)
    const schema = recordSchema(data)
    const records: HistoryRecord<T>[] = []
    const index = new Map<string, HistoryRecord<T>>()

    /** Validate identity and sequence before committing and indexing a record. */
    function store(input: unknown, persist: boolean) {
        const record = schema.parse(input)
        if (record.stream !== stream || record.sequence !== records.length + 1 || index.has(record.id)) {
            throw new Error('Invalid history sequence or duplicate record')
        }
        if (persist) {
            journal?.append(record)
        }
        index.set(record.id, record)
        records.push(record)
        return record
    }
    journal?.load().forEach((record) => store(record, false))

    /** Assign sequence and time to the input and return a detached copy. */
    const append: HistoryWriter<T>['append'] = (input) =>
        structuredClone(
            store(
                {
                    ...structuredClone(input),
                    stream,
                    sequence: records.length + 1,
                    timestamp: Date.now(),
                },
                true,
            ),
        )

    /** Delete persistent state before clearing both live indexes. */
    function remove() {
        journal?.remove()
        records.length = 0
        index.clear()
    }

    /** Bind a visibility predicate to lookups, queries and searches. */
    const reader = (visible: (data: T) => boolean = () => true) => createReader(records, index, visible)
    return {
        append,
        reader,
        remove,
        /** Return detached payloads in sequence order for host recovery. */
        all: () => records.map((record) => structuredClone(record.data)),
    }
}
