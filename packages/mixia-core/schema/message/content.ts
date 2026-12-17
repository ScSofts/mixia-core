import { z } from 'zod'
import { deliverableSchema } from '../task.js'
import { nonempty, stringsSchema, storageId } from '../values.js'

const media = { source: nonempty, mime_type: nonempty }

/** Validate the identity, grants and designated approver of a permission request. */
export const permissionSchema = z.strictObject({
    id: nonempty,
    tid: nonempty,
    kernel_tid: nonempty,
    abilities: stringsSchema,
    reason: nonempty,
    approver: nonempty,
})
const toolResult = z
    .strictObject({
        type: z.literal('tool_result'),
        call_id: z.uuid(),
        success: z.boolean(),
        result: z.json().optional(),
        error: z.strictObject({ code: nonempty, message: z.string() }).optional(),
    })
    .refine((item) =>
        item.success ? item.result !== undefined && !item.error : !!item.error && item.result === undefined,
    )

/**
 * Discriminate conversation blocks by type before processing their payloads.
 * Tool results carry either a JSON value or an error. References point to originals
 * without embedding their content. Media blocks hold source descriptors.
 */
export const contentSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('text'), text: z.string() }),
    z.strictObject({
        type: z.literal('image'),
        ...media,
        detail: z.enum(['low', 'high', 'auto']).optional(),
    }),
    z.strictObject({ type: z.literal('audio'), ...media }),
    z.strictObject({
        type: z.literal('file'),
        path: nonempty,
        workspace_id: storageId.optional(),
        revision: nonempty.optional(),
    }),
    z.strictObject({ type: z.literal('artifact'), id: nonempty }),
    z.strictObject({
        type: z.literal('tool_call'),
        call_id: z.uuid(),
        name: nonempty,
        arguments: z.record(z.string(), z.json()),
    }),
    toolResult,
    z.strictObject({ type: z.literal('permission'), request: permissionSchema }),
    z.strictObject({ type: z.literal('deliverable'), value: deliverableSchema }),
    z.strictObject({
        type: z.literal('summary'),
        level: z.int().positive(),
        content: nonempty,
        references: z.uuid().array().min(1),
    }),
    z.strictObject({
        type: z.literal('reference'),
        message_id: z.uuid(),
        description: z.string().optional(),
    }),
])

/** Represents a single text, media, operation or runtime block within a message. */
export type MessageContent = z.infer<typeof contentSchema>
