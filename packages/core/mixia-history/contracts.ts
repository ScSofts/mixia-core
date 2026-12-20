import { z } from 'zod'

/** Validate an exclusive sequence cursor, traversal direction and bounded page size. */
export const querySchema = z.strictObject({
    cursor: z.int().positive().optional(),
    direction: z.enum(['forward', 'backward']).optional(),
    limit: z.int().min(1).max(100).optional(),
})

/** Require a nonempty literal query alongside the pagination options. */
export const searchSchema = querySchema.extend({ text: z.string().min(1).max(512) })

/** Wrap the supplied payload schema in the persistent stream envelope. */
export const recordSchema = <T>(data: z.ZodType<T>) =>
    z.strictObject({
        id: z.string().min(1),
        stream: z.string().min(1),
        sequence: z.int().positive(),
        timestamp: z.int().nonnegative(),
        type: z.string().min(1),
        data,
    })

/**
 * Stores one immutable logical entry in a named stream.
 * The writer provides a unique ID and type. The stream assigns a one-based sequence
 * and a Unix timestamp in milliseconds. The caller schema determines data.
 */
export type HistoryRecord<T> = z.infer<ReturnType<typeof recordSchema<T>>>

/** Select a page after or before an exclusive cursor. Defaults to the newest 20 records. */
export type HistoryQuery = z.infer<typeof querySchema>

/** Match literal text against serialized data with case folding. */
export type HistorySearch = z.infer<typeof searchSchema>

/**
 * Returns detached records in chronological order, even for backward traversal.
 * Pass next as the cursor with the same direction and filter. Null marks the end.
 */
export interface HistoryPage<T> {
    records: HistoryRecord<T>[]
    next: number | null
}

/**
 * Provides read-only access to the entries visible to its caller.
 * Hidden records are indistinguishable from missing IDs in direct lookups.
 * Returned snapshots may be edited without changing the underlying stream.
 */
export interface HistoryReader<T> {
    /** Return a detached record or undefined for a missing or inaccessible ID. */
    read(id: string): HistoryRecord<T> | undefined

    /** Fetch one page using the requested traversal direction. */
    query(options?: HistoryQuery): HistoryPage<T>

    /** Page through visible records containing the requested text. */
    search(options: HistorySearch): HistoryPage<T>
}

/**
 * Appends validated data with stream-assigned sequencing.
 * Duplicate IDs and invalid payloads fail before publication.
 */
export interface HistoryWriter<T> {
    /** Persist one record and return its detached envelope. */
    append(record: Pick<HistoryRecord<T>, 'id' | 'type' | 'data'>): HistoryRecord<T>
}

/** Controls deletion of the bound stream. The host must authorize access. */
export interface HistoryManager {
    /** Remove all persisted entries and clear the in-memory index. */
    remove(): void
}

/**
 * Defines synchronous persistence for one stream with a single writer.
 * The stream validates loaded envelopes. A failed append must throw before the
 * caller publishes the record to readers.
 */
export interface Journal {
    /** Return committed envelopes in their original order. */
    load(): unknown[]

    /** Commit a serialized envelope to the backing store. */
    append(record: unknown): void

    /** Delete the backing journal if present. */
    remove(): void
}
