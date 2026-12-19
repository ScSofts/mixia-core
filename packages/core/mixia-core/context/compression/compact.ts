import { check } from '../../common.js'
import type { State } from '../../task/state.js'
import type { CompactOptions, ContextOptions } from '../../schema/context.js'
import type { Budget } from '../budget.js'
import { summarize } from './summary.js'
import { partition, selectRecent } from './selection.js'
import { planWindow } from './policy.js'

/**
 * Assemble a bounded context and commit the new boundary after validation.
 * Pinned input and the latest exchange take precedence over summary text.
 * Manual calls also report token estimates. All original records stay intact.
 */
export function compact(s: State, budget: Budget, config: ContextOptions = {}, request?: CompactOptions) {
    const { history, task } = s
    const input = partition(history, task.abilities, budget)
    const plan = planWindow(input.room, input.size, budget, config, request)
    const { items, through } = input
    if (!plan.active && !through) {
        return {
            selected: items,
            result: { before_tokens: 0, after_tokens: 0, compressed_records: 0, created_summaries: 0 },
        }
    }
    const { omitted, recent, boundary, remaining } = selectRecent(input, plan.keep, budget)
    const space = Math.min(remaining, plan.summaryLimit)
    const summary = history.summaries(omitted, space, () =>
        summarize(omitted, space, budget, plan.segmentSize, plan.levels),
    )
    const selected = [...summary, ...recent]
    check(budget.total(selected) <= budget.available, 'Context window exceeded', 'LIMIT')
    history.state.through = boundary
    return {
        selected,
        result: {
            before_tokens: request ? budget.report(items) : 0,
            after_tokens: request ? budget.report(selected) : 0,
            compressed_records: omitted.length,
            created_summaries: summary.length,
        },
    }
}
