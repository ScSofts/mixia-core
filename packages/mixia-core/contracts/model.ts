import type { ToolSchema, Args } from './tools.js'
import type { Delivery, MessageList, Task, Deliverable } from './task.js'

/**
 * Represents one string-only turn from an older checkpoint.
 * Recovery imports its text without inheriting operational privileges.
 */
export interface Turn {
    role: 'system' | 'user' | 'assistant'
    content: string
}

/**
 * Describes one provider request assembled by the runtime.
 * Messages include current instructions and the bounded conversation view.
 * Tools reflect current grants. Providers must honor the cancellation signal.
 */
export interface Inference {
    model: string
    messages: MessageList
    tools: readonly ToolSchema[]
    signal: AbortSignal
    generation: Args
}

/**
 * Carries one model decision and optional usage for budget accounting.
 * A worker submits a structured deliverable. A kernel may finish with plain text.
 * Calls execute in order and acceptance applies only to submitted direct children.
 */
export interface Response {
    content?: string
    calls?: readonly { name: string; args: Args }[]
    accept?: readonly string[]
    deliverable?: Deliverable
    usage?: { tokens: number; cost?: number }
}

/** Resolve a provider-neutral request to a response or reject on provider failure. */
export type Model = (input: Inference) => Promise<Response>

/**
 * Allow a trusted host to run inference with private task context.
 * The mailbox and results are for the current round. Do not publish these values.
 */
export type Executor = (
    input: Inference & {
        task: Task
        mailbox: readonly Delivery[]
        results: readonly unknown[]
    },
) => Promise<Response>
