import {
    querySchema,
    searchSchema,
    type HistoryRecord,
    type HistoryReader,
    type HistoryQuery,
} from '../contracts.js'

/** Bind a reader to live indexes and the caller's visibility policy. */
export function createReader<T>(
    entries: HistoryRecord<T>[],
    index: Map<string, HistoryRecord<T>>,
    visible: (data: T) => boolean,
): HistoryReader<T> {
    /** Look up a visible record by stable ID without exposing the stored object. */
    function read(id: string) {
        const item = index.get(id)
        return item && visible(item.data) ? structuredClone(item) : undefined
    }

    /** Scan from the exclusive cursor and use one extra match to detect a next page. */
    function page(options: HistoryQuery, match: (r: HistoryRecord<T>) => boolean) {
        const { direction = 'backward', cursor, limit = 20 } = options
        const step = direction === 'forward' ? 1 : -1
        const start = cursor ?? (step === 1 ? 0 : entries.length + 1)
        const results: HistoryRecord<T>[] = []

        /** Count only visible matches toward the page limit. */
        const collect = (item: HistoryRecord<T>) => {
            if (visible(item.data) && match(item)) {
                results.push(item)
            }
        }
        for (let i = start + step - 1; i >= 0 && i < entries.length && results.length <= limit; i += step) {
            collect(entries[i]!)
        }
        const next = results.length > limit ? results[limit - 1]!.sequence : null
        const selected = results.slice(0, limit)
        return { records: structuredClone(step === 1 ? selected : selected.reverse()), next }
    }

    /** Match a case-insensitive literal within the serialized payload. */
    function search(input: Parameters<HistoryReader<T>['search']>[0]) {
        const { text, ...options } = searchSchema.parse(input)
        const needle = text.toLowerCase()
        return page(options, (r) => JSON.stringify(r.data).toLowerCase().includes(needle))
    }
    return {
        read,
        /** Validate pagination options before scanning visible records. */
        query: (q = {}) => page(querySchema.parse(q), () => true),
        search,
    }
}
