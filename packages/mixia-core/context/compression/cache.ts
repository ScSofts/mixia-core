import type { Message, MessageList } from '../../contracts.js'

/** Keep one derived summary private to the calling conversation. */
export function createSummaryCache() {
    let cached: { ids: string[]; space: number; value: Message[] } | undefined

    /** Reuse a summary only when the source IDs, order and available space match. */
    function summaries(source: MessageList, space: number, generate: () => Message[]) {
        const ids = source.map((m) => m.id)
        if (
            cached &&
            cached.space === space &&
            cached.ids.length === ids.length &&
            ids.every((id, i) => id === cached?.ids[i])
        ) {
            return cached.value
        }
        const value = generate()
        cached = { ids, space, value }
        return value
    }

    return summaries
}
