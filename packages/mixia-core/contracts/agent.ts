import type { Args } from './tools.js'

/**
 * Defines a worker identity and the instructions used for each inference.
 * The directory ID remains a stable alias when a display name changes.
 * Supported abilities are a ceiling. A parent must still delegate actual grants.
 */
export interface WorkerPreset {
    id: string
    name?: string
    description: string
    model: string
    generation?: Args
    system_prompt: string
    skills: readonly string[]
    supported_abilities: readonly string[]
}

/**
 * Describes instructions selected by ID for a preset.
 * The listed requirements help with tool selection. Runtime access checks still apply.
 */
export interface Skill {
    id: string
    description: string
    instructions: string
    required_abilities: readonly string[]
}

/**
 * Bounds execution per kernel tree and per inference request.
 * Concurrency and perModel count active inference slots. Workers limits concurrent
 * worker agents across kernels. workerIdleMs retires idle assignments. agentMs
 * bounds one CLI process turn including startup. Timeouts use milliseconds.
 * Tokens and cost accumulate across the tree. contextChars limits a single request
 * when no token window is configured.
 */
export interface Limits {
    depth: number
    concurrency: number
    workers: number
    workerIdleMs: number
    agentMs: number
    perModel: number
    active: number
    rounds: number
    tokens: number
    cost: number
    toolMs: number
    lockMs: number
    contextChars: number
}

/** Supply conservative scheduling and timeout limits with uncapped lifetime spending. */
export const defaults: Limits = {
    depth: 8,
    concurrency: 8,
    workers: 4,
    workerIdleMs: 30_000,
    agentMs: 180_000,
    perModel: 4,
    active: 64,
    rounds: 100,
    tokens: Infinity,
    cost: Infinity,
    toolMs: 60_000,
    lockMs: 30_000,
    contextChars: 100_000,
}
