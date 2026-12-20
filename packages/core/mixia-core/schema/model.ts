import { messageListSchema } from './message/index.js'
import { z } from 'zod'
import { nonempty, stringsSchema, argsSchema, offsetSchema } from './values.js'
import { deliverableSchema } from './task.js'

/** Validate legacy string turns when importing checkpoints. */
export const turnSchema = z.strictObject({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string(),
})

/** Validate the complete provider request before network access. */
export const inferenceSchema = z.strictObject({
    model: nonempty,
    messages: messageListSchema,
    tools: z.array(z.strictObject({ name: nonempty, description: nonempty, parameters: argsSchema })),
    signal: z.instanceof(AbortSignal),
    generation: argsSchema,
})

/** Validate model decisions, tool calls and nonnegative usage before processing. */
export const responseSchema = z.strictObject({
    content: z.string().optional(),
    calls: z.array(z.strictObject({ name: nonempty, args: argsSchema })).optional(),
    accept: stringsSchema.optional(),
    deliverable: deliverableSchema.optional(),
    usage: z.strictObject({ tokens: offsetSchema, cost: z.number().nonnegative().optional() }).optional(),
})

/** Validate one call envelope or an entry in either batch form. */
export const batchStepSchema = z.strictObject({
    name: nonempty,
    args: argsSchema.optional(),
})

/** Validate an ordered batch of syscalls executed within a single tool call. */
export const batchSchema = z.strictObject({
    calls: z.array(batchStepSchema).min(1).max(20),
    stop_on_error: z.boolean().optional(),
})

/** Convert a Zod input object to a draft-7 tool schema without the dialect marker. */
export function jsonParameters(schema: z.ZodObject) {
    const parameters = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
    delete parameters.$schema
    return parameters
}
