import { z } from 'zod'
import { identifier, nonempty, offsetSchema, stringsSchema, workspaceId } from './values.js'

/** Accept explicit text, file paths and artifact IDs for delegation. */
export const contextItemSchema = z.union([
    z.strictObject({ type: z.literal('text'), content: nonempty }),
    z.strictObject({ type: z.literal('file'), path: nonempty }),
    z.strictObject({ type: z.literal('artifact'), id: nonempty }),
])

/** Validate task input before a worker is selected or a workspace is forked. */
export const assignmentSchema = z.strictObject({
    preset: identifier.describe('Choose a worker by name or ID from the worker list.'),
    prompt: nonempty,
    abilities: stringsSchema.optional(),
    context: z.array(contextItemSchema).optional(),
    fork: workspaceId.optional(),
})

/** Require a summary with explicit artifact, verification and outstanding issue lists. */
export const deliverableSchema = z.strictObject({
    summary: nonempty,
    artifacts: z.array(z.string()),
    verification: z.array(z.string()),
    remaining_issues: z.array(z.string()),
})

/** Accept the IDs of submitted children selected for approval. */
export const reviewSchema = z.strictObject({ accept: stringsSchema })

/** Enumerate the lifecycle states shared by live and archived tasks. */
export const taskStatusSchema = z.enum([
    'created',
    'queued',
    'running',
    'waiting',
    'submitted',
    'accepted',
    'cancelling',
    'cancelled',
    'failed',
])

/**
 * Project a task onto public operational fields and its submitted deliverable.
 * Parsing strips private prompts, context and raw failure text.
 */
export const taskMetadataSchema = z.object({
    tid: nonempty,
    parent_tid: nonempty.optional(),
    kernel_tid: nonempty,
    workspace_id: workspaceId,
    preset: identifier,
    status: taskStatusSchema,
    created_at: offsetSchema,
    abilities: stringsSchema,
    rounds: offsetSchema,
    tokens: offsetSchema,
    cost: z.number().nonnegative(),
    deliverable: deliverableSchema.optional(),
    error_code: nonempty.optional(),
})

/** Reject extra fields before publishing runtime activity to clients. */
export const eventSchema = z.strictObject({
    type: nonempty,
    time: offsetSchema,
    tid: nonempty.optional(),
    workspace_id: nonempty.optional(),
    name: nonempty.optional(),
    path: nonempty.optional(),
    target: nonempty.optional(),
    abilities: stringsSchema.optional(),
    deliverable: deliverableSchema.optional(),
    kernel_tid: nonempty.optional(),
    parent_tid: nonempty.optional(),
    request_id: nonempty.optional(),
    error_code: nonempty.optional(),
})
