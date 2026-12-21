import type { HistoryReader } from 'mixia-history'
import type { CompactOptions, CompactResult } from '../schema/context.js'
import type { z } from 'zod'
import type { ExecutionContext } from './execution.js'
import type { Task, Message } from './task.js'

/** Holds untrusted tool inputs until the corresponding parameter schema validates them. */
export type Args = Record<string, unknown>

/**
 * Describes a callable operation in the model request.
 * Parameters are JSON Schema generated from the registered tool definition.
 */
export interface ToolSchema {
    name: string
    description: string
    parameters: Args
}

/**
 * Supplies services scoped to a single authorized execution.
 * Task is an isolated snapshot. Honor signal cancellation and the lock timeout in milliseconds.
 * History reads follow current task grants. Removal is available only to authorized cleaners.
 * History and compaction callbacks expire when the operation ends.
 */
export interface ToolContext {
    task: Task
    signal: AbortSignal
    lockTimeout: number
    execution?: ExecutionContext
    history: HistoryReader<Message> & { remove?: (kernelId: string) => void }
    context: { compact: (options?: CompactOptions) => CompactResult }
}

/**
 * Defines a trusted extension and its execution policy.
 * The runtime validates arguments before resolving grants. Each alternative requires
 * every listed leaf. Optional preset restrictions use canonical worker IDs.
 */
export interface ToolDefinition extends Omit<ToolSchema, 'parameters'> {
    parameters: z.ZodObject
    // Restrict execution to canonical preset IDs even when other tasks hold delegable grants.
    presets?: readonly string[]
    // Prevent cooperative worker parking while this tool owns a live external execution.
    parkable?: boolean
    // Each alternative is a conjunction. The argument resolver selects one at run time.
    grants: readonly (readonly string[])[]

    /** Select the grant leaves required for these validated arguments. */
    requires(args: Args): readonly string[]

    /** Run the operation and return a serializable result or a promise for it. */
    execute(args: Args, context: ToolContext): unknown
}

/** Identifies a single grantable leaf by its dotted catalog path. */
export interface AbilityDefinition {
    id: string
    description: string
}

/**
 * Registers related ability leaves and executable tools as one unit.
 * The catalog checks all references and schemas before publishing the pack.
 */
export interface AbilityPack {
    id: string
    description: string
    abilities: readonly AbilityDefinition[]
    tools: readonly ToolDefinition[]
}
