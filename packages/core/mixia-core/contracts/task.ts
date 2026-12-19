import type { z } from 'zod'
import type { taskStatusSchema, contextItemSchema } from '../schema/task.js'

/** Identifies the lifecycle stage used for scheduling, waiting and recovery. */
export type TaskStatus = z.infer<typeof taskStatusSchema>

/** Describes an explicit assignment input. File and artifact reads require access. */
export type ContextItem = z.infer<typeof contextItemSchema>

/**
 * Specifies a new task before the runtime assigns its identity.
 * The preset may be a name or ID. Context and grants are explicit and private.
 * A kernel can supply a fork destination for an isolated child workspace.
 */
export interface Assignment {
    preset: string
    prompt: string
    context?: readonly ContextItem[]
    abilities?: readonly string[]
    fork?: string
}

/**
 * Carries the work a task elects to share with its reviewer.
 * Artifacts identify outputs. Verification reports checks performed and remaining
 * issues identify limits that affect acceptance.
 */
export interface Deliverable {
    summary: string
    artifacts: readonly string[]
    verification: readonly string[]
    remaining_issues: readonly string[]
}

/**
 * Tracks one assignment throughout revisions using a stable task ID.
 * The kernel ID groups descendants for limits and cancellation. A root has no parent.
 * Prompt, context and raw errors must stay out of public reports and events.
 */
export interface Task extends Required<Omit<Assignment, 'fork'>> {
    tid: string
    kernel_tid: string
    parent_tid?: string
    workspace_id: string
    created_at: number
    status: TaskStatus
    rounds: number
    tokens: number
    cost: number
    deliverable?: Deliverable
    error?: string
    error_code?: string
}

/** Expose structured conversation and mailbox types from their Zod definitions. */
export type { Message, MessageList, Delivery, MessageContent } from '../schema/message/index.js'

/**
 * Identifies an outstanding grant decision and its authorized approver.
 * Only the selected ancestor or the user may decide. A pending request grants nothing.
 */
export interface PermissionRequest {
    id: string
    tid: string
    kernel_tid: string
    abilities: string[]
    reason: string
    approver: string | 'user'
}
