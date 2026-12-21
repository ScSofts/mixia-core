import { contextSchema, type ContextOptions } from '../schema/context.js'
import { modelProfileSchema, type ModelProfile } from '../schema/model.js'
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
import type {
    AgentFactory,
    ExecutionLifecycleHooks,
    Executor,
    Limits,
    LogSink,
    Model,
    ProcessAgentsConfig,
    Skill,
    WorkerPreset,
    Args,
} from '../contracts.js'

/**
 * Configures a host runtime and the storage root it controls.
 * Process agents run separate kernel and reusable worker child processes with their own loops.
 * An explicit agent factory or embedded executor handles rounds in-process for host embedding.
 * Otherwise the model map selects a provider with a default fallback. Persistence writes plaintext journals.
 * The optional token counter receives a model name and serialized text.
 */
export interface Options {
    directory: string
    processAgents?: ProcessAgentsConfig
    agentFactory?: AgentFactory
    executor?: Executor
    model?: string
    models?: Record<string, Model>
    modelProfiles?: Record<string, ModelProfile>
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
    execution?: ExecutionLifecycleHooks
    onLog?: LogSink
}

// Hosts may pass the exported defaults. TOML budgets must remain finite.
const hostLimits = limitsSchema.extend({
    tokens: limitsSchema.shape.tokens.or(z.literal(Infinity)),
    cost: limitsSchema.shape.cost.or(z.literal(Infinity)),
})
const processAgentsSchema = z.strictObject({
    kernel: z.instanceof(URL),
    worker: z.instanceof(URL),
    settings: z.unknown(),
    deadlineMs: z.int().positive().max(2147483647),
})
const executionHooksSchema = z.strictObject({
    onSlotRelease: callable<NonNullable<ExecutionLifecycleHooks['onSlotRelease']>>().optional(),
    onTaskStop: callable<NonNullable<ExecutionLifecycleHooks['onTaskStop']>>().optional(),
    onWorkspaceReplace: callable<NonNullable<ExecutionLifecycleHooks['onWorkspaceReplace']>>().optional(),
    describeOwner: callable<NonNullable<ExecutionLifecycleHooks['describeOwner']>>().optional(),
    close: callable<NonNullable<ExecutionLifecycleHooks['close']>>().optional(),
})
const runtimeOptions = z.object({
    directory: nonempty,
    processAgents: processAgentsSchema.optional(),
    agentFactory: callable<AgentFactory>().optional(),
    executor: callable<Executor>().optional(),
    model: nonempty.optional(),
    models: z.record(nonempty, callable<Model>()).optional(),
    modelProfiles: z.record(nonempty, modelProfileSchema).optional(),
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
    execution: executionHooksSchema.optional(),
    onLog: callable<LogSink>().optional(),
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
        const profile = options.modelProfiles?.[model]
        const wireModel = profile?.model ?? model
        const provider = models.get(model) ?? models.get(wireModel) ?? options.provider
        check(provider, 'Missing provider for ' + model)
        return provider({ messages, tools, signal, generation, model: wireModel })
    }
}
