import { messageListSchema } from './message/index.js'
import { z } from 'zod'
import { nonempty, stringsSchema, argsSchema, offsetSchema } from './values.js'
import { deliverableSchema } from './task.js'
import { compactResultSchema } from './context.js'

/** Authoritative list of supported model reasoning effort levels. */
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const

/** Supported reasoning effort level forwarded to compatible model providers. */
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number]

/** Validate a supported reasoning effort level. */
export const reasoningEffortSchema = z.enum(REASONING_EFFORTS)

/**
 * Public, non-sensitive model profile shared across runtimes, child agents and RPC clients.
 * Never includes transport credentials (`api_key`), endpoints or pricing details.
 */
export const modelProfileSchema = z.strictObject({
    id: nonempty,
    model: nonempty,
    context_window: z.int().positive().optional(),
    reserve_tokens: z.int().nonnegative().optional(),
    reasoning_effort: reasoningEffortSchema.optional(),
    generation: argsSchema.optional(),
})

/** Non-sensitive model descriptor containing wire model ID, context window and effort defaults. */
export type ModelProfile = z.infer<typeof modelProfileSchema>

/**
 * Validate a live model or reasoning effort switch request.
 * Omit `tid` to change the runtime default for future tasks; provide `tid` to switch an active task.
 */
export const modelSwitchOptionsSchema = z
    .strictObject({
        tid: z.uuid().optional(),
        model: nonempty.optional(),
        reasoning_effort: reasoningEffortSchema.optional(),
    })
    .refine(
        (value) => value.model !== undefined || value.reasoning_effort !== undefined,
        'Specify at least one of model or reasoning_effort',
    )

/** Parameters accepted by live model and reasoning effort switching. */
export type ModelSwitchOptions = z.infer<typeof modelSwitchOptionsSchema>

/** Report the switched model, active reasoning effort and any pre-switch compaction summary. */
export const modelSwitchResultSchema = z.strictObject({
    tid: z.uuid().optional(),
    previous_model: nonempty,
    model: nonempty,
    reasoning_effort: reasoningEffortSchema.optional(),
    compacted: z.boolean(),
    compaction: compactResultSchema.optional(),
})

/** Result returned after switching the runtime default or an active task's model or effort. */
export type ModelSwitchResult = z.infer<typeof modelSwitchResultSchema>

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
