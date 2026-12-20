import { z } from 'zod'
import { nonempty, offsetSchema, stringsSchema } from '../values.js'
import { contentSchema } from './content.js'

/** Expose the block schemas used by messages and permission requests. */
export * from './content.js'

/** Identify the actual origin independently of the provider-facing role. */
export const senderSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('user') }),
    z.strictObject({ type: z.literal('runtime') }),
    z.strictObject({ type: z.literal('agent'), tid: nonempty }),
    z.strictObject({ type: z.literal('tool'), name: nonempty }),
])
const metadata = z.strictObject({
    model: nonempty.optional(),
    tokens: offsetSchema.optional(),
    input_tokens: offsetSchema.optional(),
    output_tokens: offsetSchema.optional(),
    cost: z.number().nonnegative().optional(),
    duration_ms: offsetSchema.optional(),
    required_abilities: stringsSchema.optional(),
})

/**
 * Validate role, sender and content together before accepting a message.
 * System text comes from the runtime. Tool results belong to tool senders.
 * Only runtime-originated user messages can carry summaries or permission requests.
 */
export const messageSchema = z
    .strictObject({
        id: z.uuid(),
        role: z.enum(['system', 'user', 'assistant', 'tool']),
        sender: senderSchema,
        content: contentSchema.array().min(1).readonly(),
        created_at: offsetSchema,
        reply_to: z.uuid().optional(),
        metadata: metadata.optional(),
    })
    .refine(({ role, sender, content }) => {
        if (role === 'system') {
            return sender.type === 'runtime' && content.every((block) => block.type === 'text')
        }
        if (role === 'tool') {
            return sender.type === 'tool' && content.every((block) => block.type === 'tool_result')
        }
        if (role === 'assistant') {
            return (
                sender.type === 'agent' &&
                content.every((block) => ['text', 'tool_call', 'deliverable'].includes(block.type))
            )
        }
        if (sender.type === 'tool') {
            return false
        }
        return content.every(
            (block) =>
                !['tool_call', 'tool_result'].includes(block.type) &&
                (!['permission', 'summary', 'reference'].includes(block.type) || sender.type === 'runtime'),
        )
    })
    .readonly()

/** Validate a chronological, read-only sequence of conversation messages. */
export const messageListSchema = messageSchema.array().readonly()

/** Attach a recipient and delivery time without changing the underlying message. */
export const deliverySchema = z.strictObject({
    to: nonempty,
    delivered_at: offsetSchema,
    message: messageSchema,
})

/**
 * Records one private conversation entry with a stable UUID and creation time in milliseconds.
 * Use reply_to for the parent assistant message and call_id for its individual tool call.
 * Metadata may restrict later access even when the entry is still retained.
 */
export type Message = z.infer<typeof messageSchema>

/** Preserves chronological order. Assembly selects a bounded view without mutating the list. */
export type MessageList = z.infer<typeof messageListSchema>

/** Identifies the user, runtime, sending agent or executing tool. */
export type MessageSender = z.infer<typeof senderSchema>

/** Carries one message to a task mailbox. The envelope records delivery time in milliseconds. */
export type Delivery = z.infer<typeof deliverySchema>
