import { z } from 'zod'
import { querySchema, searchSchema } from 'mixia-history'
const positive = z.int().positive()
const ratio = z.number().gt(0).lt(1)

/** Define automatic trigger and target ratios, segment budgets in tokens and nesting depth. */
export const contextDefaults = {
    enabled: true,
    trigger: 0.85,
    target: 0.57,
    segment_size: 8192,
    summary_size: 1024,
    max_levels: 2,
} as const

/**
 * Validate per-request limits and compression settings.
 * Trigger must exceed target. Reserving output requires an explicit token window.
 */
export const contextSchema = z
    .strictObject({
        window: positive.optional(),
        reserve: z.int().nonnegative().optional(),
        recent: positive.optional(),
        compression: z
            .strictObject({
                enabled: z.boolean().optional(),
                trigger: ratio.optional(),
                target: ratio.optional(),
                segment_size: positive.optional(),
                summary_size: positive.optional(),
                max_levels: positive.max(8).optional(),
            })
            .optional(),
        retrieval: z
            .strictObject({
                enabled: z.boolean().optional(),
                max_tokens: positive.optional(),
                max_requests: positive.optional(),
            })
            .optional(),
    })
    .refine(
        (c) =>
            (c.compression?.trigger ?? contextDefaults.trigger) >
            (c.compression?.target ?? contextDefaults.target),
    )
    .refine((c) => (c.window === undefined ? !c.reserve : c.window > (c.reserve ?? 0)))

/** Configure the optional token window, recent history and per-round recall limits. */
export type ContextOptions = z.infer<typeof contextSchema>

/** Accept an optional positive target for compressible history in tokens. */
export const compactOptionsSchema = z.strictObject({ target_tokens: positive.optional() })

/** Restrict compaction reports to usage and record counts. */
export const compactResultSchema = z.strictObject({
    before_tokens: z.int().nonnegative(),
    after_tokens: z.int().nonnegative(),
    compressed_records: z.int().nonnegative(),
    created_summaries: z.int().nonnegative(),
})

/** Provide a soft history target while keeping mandatory messages intact. */
export type CompactOptions = z.infer<typeof compactOptionsSchema>

/**
 * Reports estimated full request sizes and the selected summary counts.
 * Compression changes the inference view and preserves original history.
 */
export type CompactResult = z.infer<typeof compactResultSchema>

/** Reuse stream pagination for task-local message listings. */
export const listContextSchema = querySchema

/** Reuse literal history search with task-local cursor semantics. */
export const searchContextSchema = searchSchema

/** Validate a message reference and a UTF-16 page range for serialized blocks. */
export const readContextSchema = z.strictObject({
    message_id: z.uuid().optional(),
    offset: z.int().nonnegative().optional(),
    limit: positive.max(8192).optional(),
})
