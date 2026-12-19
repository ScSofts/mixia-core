import { contextSchema, type ContextOptions } from '../schema/context.js'
import { z } from 'zod'
import {
    argsSchema,
    callable,
    limitsSchema,
    nonempty,
    skillSchema,
    stringsSchema,
    validate,
    presetSchema,
} from '../schema.js'
import { check } from '../common.js'
import { defaults } from '../contracts.js'
import type { AgentFactory, Executor, Limits, Model, Skill, WorkerPreset, Args } from '../contracts.js'

/**
 * Configures a host runtime and the storage root it controls.
 * An agent factory takes precedence and isolates each admitted assignment.
 * An explicit embedded executor handles rounds. Otherwise the model map selects a
 * provider with a default fallback. Persistence writes plaintext journals.
 * The optional token counter receives a model name and serialized text.
 */
export interface Options {
    directory: string
    agentFactory?: AgentFactory
    executor?: Executor
    model?: string
    models?: Record<string, Model>
    provider?: Model
    kernel?: { instructions?: string; memory?: string; skills?: readonly string[] }
    workspaceModel?: (workspace: string) => string | Promise<string>
    workers?: WorkerPreset[]
    skills?: Skill[]
    limits?: Partial<Limits>
    generation?: Args
    persist?: boolean
    historyDirectory?: string
    context?: ContextOptions
    countTokens?: (model: string, text: string) => number
}

// Hosts may pass the exported defaults. TOML budgets must remain finite.
const hostLimits = limitsSchema.extend({
    tokens: limitsSchema.shape.tokens.or(z.literal(Infinity)),
    cost: limitsSchema.shape.cost.or(z.literal(Infinity)),
})
const runtimeOptions = z.object({
    directory: nonempty,
    agentFactory: callable<AgentFactory>().optional(),
    executor: callable<Executor>().optional(),
    model: nonempty.optional(),
    models: z.record(nonempty, callable<Model>()).optional(),
    provider: callable<Model>().optional(),
    kernel: z
        .strictObject({
            instructions: z.string().optional(),
            memory: z.string().optional(),
            skills: stringsSchema.optional(),
        })
        .optional(),
    workspaceModel: callable<(workspace: string) => string | Promise<string>>().optional(),
    workers: presetSchema.array().optional(),
    skills: skillSchema.array().optional(),
    limits: hostLimits.partial().optional(),
    generation: argsSchema.optional(),
    historyDirectory: nonempty.optional(),
    context: contextSchema.optional(),
    countTokens: callable<(model: string, text: string) => number>().optional(),
    persist: z.boolean().optional(),
})

/** Validate host settings and fill missing model and scheduling defaults. */
export function resolveOptions(input: Options) {
    const options = validate(runtimeOptions, input, 'runtime options', 'CONFIG')
    return { ...options, limits: { ...defaults, ...options.limits }, model: options.model ?? 'default' }
}

/** Holds normalized host options with complete execution limits. */
export type Settings = ReturnType<typeof resolveOptions>

/** Use the host executor or select a provider by model for each request. */
export function createExecutor(options: Settings): Executor {
    if (options.executor) {
        return options.executor
    }
    const models = new Map(Object.entries(options.models ?? {}))

    /** Forward only model-facing fields to the selected provider. */
    return ({ messages, tools, signal, generation, model }) => {
        const provider = models.get(model) ?? options.provider
        check(provider, 'Missing provider for ' + model)
        return provider({ messages, tools, signal, generation, model })
    }
}
