import { segments, combine, type Segment } from './segments.js'
import type { Message, MessageList } from '../../contracts.js'
import { createMessage } from '../../message/create.js'
import type { Budget } from '../budget.js'

/** Build a summary from the newest segments that fit or return an empty list. */
export function summarize(
    items: MessageList,
    limit: number,
    budget: Budget,
    size: number,
    levels: number,
): Message[] {
    if (!items.length || limit <= 0) {
        return []
    }
    let parts = segments(items, size, budget)
    while (parts.length > 4 && parts[0]!.level < levels) {
        parts = combine(parts)
    }
    const references = [...new Set([items[0]!.id, items.at(-1)!.id])]

    /** Bind derived text to the original endpoints and hierarchy level. */
    const summary = (content: string) =>
        createMessage({
            role: 'user',
            sender: { type: 'runtime' },
            content: [
                {
                    type: 'summary',
                    level: parts[0]!.level,
                    references,
                    content,
                },
            ],
        })
    const title = items.length + ' earlier messages. Recall via context-list and context-read.'
    let value = summary(title)
    if (budget.cost(value) > limit) {
        return []
    }

    /** Prepend an older extract only if the complete summary still fits. */
    const include = (p: Segment) => {
        const candidate = p.first + '..' + p.last + ' ' + p.description + '\n' + lines
        const next = summary(title + '\n' + candidate)
        if (budget.cost(next) > limit) {
            return
        }
        lines = candidate
        value = next
    }
    let lines = ''
    parts.reverse().forEach(include)
    return [value]
}
