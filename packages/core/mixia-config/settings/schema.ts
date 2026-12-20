import { z } from 'zod'
import { identifier, contextSchema, limitsSchema, workspaceId } from 'mixia-core'
const text = z.string().regex(/\S/)
const count = z.int().positive()
const limits = limitsSchema.partial()

const generation = z
    .strictObject({
        temperature: z.number(),
        top_p: z.number(),
        max_output_tokens: count,
        max_completion_tokens: count,
    })
    .partial()

// Only these settings can be changed by an authorized global configuration worker.
const agentFields = {
    model: text.optional(),
    skills: z.array(text).optional(),
    generation: generation.optional(),
}

/** Limit authorized worker changes to agent settings and require the prior revision. */
export const changeSchema = z.strictObject({ revision: text, ...agentFields })

/** Authoritative list of supported host model provider adapter identifiers. */
export const PROVIDER_ADAPTERS = ['openai-responses', 'chat-completions'] as const

/** Union of supported host model provider adapter identifiers. */
export type ProviderAdapterId = (typeof PROVIDER_ADAPTERS)[number]

/**
 * Private host connection shared by the kernel and workers. The adapter selects
 * the wire protocol independently of the optional full request URL. Prices
 * must be supplied together and are measured per million tokens.
 */
export const providerSchema = z.strictObject({
    adapter: z.enum(PROVIDER_ADAPTERS),
    endpoint: z.url({ protocol: /^https?$/ }).optional(),
    api_key: z.string().regex(/^\S+$/).optional(),
    prices: z.strictObject({ input: z.number().nonnegative(), output: z.number().nonnegative() }).optional(),
})

/** Validate supported root TOML fields and reject misspelled keys. */
export const globalSchema = z.strictObject({
    ...agentFields,
    workspace: workspaceId.optional(),
    persist: z.boolean().optional(),
    provider: providerSchema.optional(),
    limits: limits.optional(),
    context: contextSchema.optional(),
})

/** Validate optional preset overrides while retaining the folder ID as an alias. */
export const workerSchema = z.strictObject({
    ...agentFields,
    name: identifier.optional(),
    description: text.optional(),
    supported_abilities: z.array(text).optional(),
})

/** Limit workspace-specific overrides to the kernel model. */
export const workspaceSchema = globalSchema.pick({ model: true })
