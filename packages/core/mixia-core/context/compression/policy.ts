import { check } from '../../common.js'
import type { CompactOptions, ContextOptions } from '../../schema/context.js'
import { contextDefaults } from '../../schema/context.js'
import type { Budget } from '../budget.js'

/** Allocate remaining space between recent data and summaries. Manual requests bypass the trigger. */
export function planWindow(
    room: number,
    size: number,
    budget: Budget,
    config: ContextOptions,
    request?: CompactOptions,
) {
    const policy = { ...contextDefaults, ...config.compression }
    const automatic = policy.enabled && size > room * policy.trigger
    if (!policy.enabled && !request) {
        check(size <= room, 'Compression disabled and context full', 'LIMIT')
    }
    const base = request ? Math.min(size, room) : room
    const target = request?.target_tokens
        ? budget.fromTokens(request.target_tokens)
        : Math.floor(base * policy.target)
    const desired = request || automatic ? Math.min(room, target) : room
    const summaryLimit = Math.min(Math.floor(desired / 4), budget.fromTokens(policy.summary_size))
    const minimum = request ? 0 : budget.fromTokens(config.recent ?? 0)
    const keep = Math.min(room, Math.max(desired - summaryLimit, minimum))
    return {
        active: !!request || automatic,
        keep,
        summaryLimit,
        segmentSize: budget.fromTokens(policy.segment_size),
        levels: policy.max_levels,
    }
}
