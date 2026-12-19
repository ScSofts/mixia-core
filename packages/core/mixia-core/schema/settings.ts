import { z } from 'zod'
import { identifier, nonempty, stringsSchema, argsSchema } from './values.js'

/** Check a skill's identity, instructions and declared ability requirements. */
export const skillSchema = z.strictObject({
    id: nonempty,
    description: nonempty,
    instructions: nonempty,
    required_abilities: stringsSchema,
})

/** Validate a complete worker preset after configuration defaults are applied. */
export const presetSchema = z.strictObject({
    id: identifier,
    name: identifier.optional(),
    description: nonempty,
    model: nonempty,
    generation: argsSchema.optional(),
    skills: stringsSchema,
    supported_abilities: stringsSchema,
    system_prompt: nonempty,
})
const count = z.int().positive()
const timeout = count.max(2_147_483_647)

/** Require positive finite budgets and timeouts supported by Node timers. */
export const limitsSchema = z.strictObject({
    depth: count,
    concurrency: count,
    workers: count,
    workerIdleMs: timeout,
    agentMs: timeout,
    perModel: count,
    active: count,
    rounds: count,
    tokens: count,
    cost: z.number().positive(),
    toolMs: timeout,
    lockMs: timeout,
    contextChars: count,
})
