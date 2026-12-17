import type { Message, MessageContent, MessageList } from '../../contracts.js'
import type { Budget } from '../budget.js'

/** Extract a bounded operation, outcome or text fragment from a content block. */
function describe(block: MessageContent) {
    switch (block.type) {
        case 'tool_call':
            return 'call ' + block.name
        case 'tool_result':
            return block.success
                ? 'ok ' + JSON.stringify(block.result).slice(0, 96)
                : 'error ' + block.error?.code
        case 'text':
            return block.text.slice(0, 160)
        case 'deliverable':
            return [block.value.summary, ...block.value.artifacts].join(' ').slice(0, 180)
        case 'permission':
            return 'permission ' + block.request.id
        default:
            return block.type
    }
}

/** Prefix a message excerpt with its original role. */
function detail(m: Message) {
    return m.role + ' ' + m.content.map(describe).join(' ').slice(0, 200)
}

/**
 * Describes a contiguous history range using original message IDs.
 * Level one holds direct excerpts. Higher levels consolidate neighboring ranges.
 */
export interface Segment {
    first: string
    last: string
    level: number
    description: string
}

/** Partition older messages by cost and preserve excerpts at both ends. */
export function segments(items: MessageList, size: number, budget: Budget) {
    const parts: Segment[] = []
    let used = 0
    items.forEach((m) => {
        const amount = budget.cost(m)
        const current = parts.at(-1)
        if (!current || used + amount > size) {
            parts.push({ first: m.id, last: m.id, level: 1, description: detail(m) })
            used = amount
            return
        }
        current.last = m.id
        current.description = current.description.slice(0, 240) + ' | ' + detail(m)
        used += amount
    })
    return parts
}

/** Condense up to four neighboring ranges into each higher-level segment. */
export function combine(items: Segment[]) {
    return Array.from({ length: Math.ceil(items.length / 4) }, (_, i) => {
        const children = items.slice(i * 4, i * 4 + 4)
        return {
            first: children[0]!.first,
            last: children.at(-1)!.last,
            level: children[0]!.level + 1,
            description: children.map((c) => c.description.slice(0, 72)).join(' / '),
        }
    })
}
