import type { Message, MessageList } from '../../contracts.js'
import { groupMessages } from '../../message/group.js'
import type { Conversation } from '../history.js'
import { visible } from '../history.js'
import { check } from '../../common.js'
import type { Budget } from '../budget.js'
import { reduceLast } from './excerpts.js'

/**
 * Groups an assistant action and its results for selection.
 * End is a one-based history position. Cost uses the active budget unit.
 */
interface Exchange {
    messages: Message[]
    end: number
    cost: number
}

/** Filter inaccessible entries, pin current instructions and price the remaining exchanges. */
export function partition(history: Conversation, grants: readonly string[], budget: Budget) {
    const { messages, transient, pinned, state } = history
    const positions = new Map(messages.map((m, i) => [m.id, i + 1]))
    const items = messages.filter((m) => visible(m, grants)).map((m) => transient.get(m.id) ?? m)
    const latest = items.findLast((m) => m.sender.type === 'agent' && m.role === 'user')

    /** Keep assigned context and the latest agent correction verbatim. */
    const fixed = (m: Message) => pinned.has(m.id) || m === latest
    const mandatory = items.filter(fixed)
    const room = budget.available - budget.total(mandatory)
    check(room >= 0, 'Required messages exceed context window', 'LIMIT')
    const optional = groupMessages(items)
        .filter((g) => !fixed(g[0]!))
        .map((group) => ({
            messages: group,
            end: positions.get(group.at(-1)!.id)!,
            cost: budget.total(group),
        }))
    const size = optional.filter((g) => g.end > state.through).reduce((sum, g) => sum + g.cost, 0)
    return { items, mandatory, optional, room, size, through: state.through }
}

/** Find the earliest exchange that can remain alongside the latest one. */
function suffix(groups: Exchange[], keep: number, through: number) {
    let start = groups.length - 1
    let used = groups[start]?.cost ?? 0

    /** Check available space and the previous compaction boundary before extending the suffix. */
    const fits = (group: Exchange) => group.end > through && used + group.cost <= keep
    while (start > 0 && fits(groups[start - 1]!)) {
        start--
        used += groups[start]!.cost
    }
    return Math.max(0, start)
}

/**
 * Keep recent exchanges in order, shortening an oversized last exchange if necessary.
 * Return the omitted records, remaining capacity and a monotonic boundary.
 */
export function selectRecent(input: ReturnType<typeof partition>, keep: number, budget: Budget) {
    const { optional, items, mandatory, room, through } = input
    const start = suffix(optional, keep, through)
    const omitted = optional.slice(0, start).flatMap((g) => g.messages)
    const last = optional.at(-1)
    const large = last && last.cost > room
    const short: MessageList = large ? reduceLast(last.messages, room, budget) : []
    const tail = large ? [] : optional.slice(start).flatMap((g) => g.messages)
    const retained = new Set([...mandatory, ...tail])
    const recent = [...items.filter((m) => retained.has(m)), ...short]
    const boundary = Math.max(through, optional[start - 1]?.end ?? 0)
    return { omitted, recent, boundary, remaining: budget.available - budget.total(recent) }
}
