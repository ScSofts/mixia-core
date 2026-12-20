import { z } from 'zod'
import { querySchema, searchSchema } from 'mixia-history'
import { nonempty, offsetSchema, storageId } from './values.js'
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

/** Supply the per-read token budget and per-round request quota for private history recall. */
export const retrievalDefaults = { enabled: true, max_tokens: 4096, max_requests: 8 } as const

/** Define default inline tool-result limits, RAM cache budget and additional UTF-8 page ceiling. */
export const viewDefaults = {
    max_bytes: 8192,
    max_lines: 300,
    max_store_bytes: 16 * 1024 * 1024,
    max_file_bytes: 2 * 1024 * 1024,
} as const

/** Validate optional general tool-result and view buffer limits. */
export const viewOptionsSchema = z.strictObject({
    max_bytes: positive.optional(),
    max_lines: positive.optional(),
    max_store_bytes: positive.optional(),
    max_file_bytes: positive.optional(),
})

/** Configure optional inline tool-result limits, RAM cache size and safe UTF-8 file cap. */
export type ViewOptions = z.infer<typeof viewOptionsSchema>

/** Resolved positive byte and line limits governing tool results, views and text edits. */
export interface ViewPolicy {
    max_bytes: number
    max_lines: number
    max_store_bytes: number
    max_file_bytes: number
}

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
        view: viewOptionsSchema.optional(),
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

/** Resolve configured view limits with defaults for bytes, lines, cache and file caps. */
export function resolveViewPolicy(config?: ContextOptions): ViewPolicy {
    return { ...viewDefaults, ...config?.view }
}

/** Validate scalar metadata preserved alongside truncated tool result previews. */
export const viewMetaValueSchema = z.union([z.string(), z.number(), z.boolean()])

/** Identify the workspace file and observed stat version backing a lazy full-file view. */
export const viewFileSourceSchema = z.strictObject({
    workspace_id: storageId,
    path: nonempty,
    version: nonempty,
    size: offsetSchema,
})

/** Describes the workspace path and stat version bound to a file-backed view. */
export type ViewFileSource = z.infer<typeof viewFileSourceSchema>

/** Validate one persisted tool-result view record stored in a task's private view journal. */
export const viewRecordSchema = z.strictObject({
    call_id: z.uuid(),
    tool: z.string().min(1),
    grants: z.array(z.string().min(1)),
    text: z.string(),
    bytes: z.int().nonnegative(),
    lines: z.int().nonnegative().nullable(),
    meta: z.record(z.string(), viewMetaValueSchema),
    truncated: z.boolean(),
    created_at: z.int().nonnegative(),
    source: viewFileSourceSchema.optional(),
})

/** Represents a validated persisted tool-result view record. */
export type ViewRecord = z.infer<typeof viewRecordSchema>

/** Validate pagination options when listing stored tool-result views for the current task. */
export const listViewSchema = z.strictObject({
    limit: positive.max(100).optional(),
})

/** Validate seek (line or byte offset) and limit parameters for view-read. */
export const readViewSchema = z
    .strictObject({
        call_id: z.uuid(),
        line: positive.optional(),
        offset: z.int().nonnegative().optional(),
        max_lines: positive.optional(),
        max_bytes: positive.optional(),
    })
    .refine((v) => !(v.line !== undefined && v.offset !== undefined), 'Specify either line or offset')

/** Validate literal search parameters over a stored tool result by call ID. */
export const searchViewSchema = z.strictObject({
    call_id: z.uuid(),
    query: z.string().min(1).max(512),
    case_sensitive: z.boolean().optional(),
    context_lines: z.int().min(0).max(5).optional(),
    offset: z.int().nonnegative().optional(),
    limit: positive.max(100).optional(),
})

/** Validate line-scoped regex match parameters over a stored tool result by call ID. */
export const matchViewSchema = z.strictObject({
    call_id: z.uuid(),
    pattern: z.string().min(1).max(256),
    flags: z
        .string()
        .regex(/^[iu]*$/)
        .optional(),
    context_lines: z.int().min(0).max(5).optional(),
    offset: z.int().nonnegative().optional(),
    limit: positive.max(100).optional(),
})
