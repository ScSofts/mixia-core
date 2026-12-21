import type { SandboxContainerInfo } from './execution.js'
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

/** Identifies whether an isolated child process runs a dedicated kernel or pooled worker. */
export type AgentRole = 'kernel' | 'worker'

/**
 * One exclusive agent assignment. The task ID and kernel owner are immutable.
 * A worker slot can have many successive assignments, each with its own identity.
 * Kernels have dedicated agents outside the numbered worker pool.
 */
export interface AssignmentIdentity {
    tid: string
    kernel_tid: string
    assignment: string
    slot?: number
}

/**
 * Operational snapshot of one dedicated kernel process managed directly by the runtime.
 * Exposes only non-sensitive process and task metadata.
 */
export interface KernelProcessInfo {
    tid: string
    workspace_id: string
    pid: number | null
    status: string
    container?: SandboxContainerInfo | null
}

/**
 * Operational snapshot of one pooled worker process slot managed directly by the runtime.
 * Idle slots carry tid: null and are ready to receive a new task assignment.
 */
export interface WorkerProcessInfo {
    slot: number
    pid: number | null
    busy: boolean
    tid: string | null
    container?: SandboxContainerInfo | null
}

/** Aggregate capacity counts for the shared worker pool. */
export interface WorkerPoolStatus {
    maximum: number
    allocated: number
    busy: number
}

/** Live inventory of kernel processes, reusable worker processes and pool capacity. */
export interface ProcessInventory {
    kernels: KernelProcessInfo[]
    workers: WorkerProcessInfo[]
    pool: WorkerPoolStatus
}

/**
 * Configures separate kernel and reusable worker Node.js entry modules for process-owned loops.
 * Settings must be JSON serializable and travel once via IPC on child initialization.
 */
export interface ProcessAgentsConfig {
    kernel: URL
    worker: URL
    settings: unknown
    deadlineMs: number
}

/**
 * Start a private agent for an assignment. Report unexpected exit even between
 * turns. close must be idempotent and settle only after execution has stopped,
 * even when reporting a cleanup failure. A rejection fails the owning task
 * unless it is already stopping. The pool can then safely reuse the slot.
 */
export type AgentFactory = (
    identity: AssignmentIdentity,
    fail: (error: Error) => void,
) => {
    execute: Executor
    close: () => Promise<void>
}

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
