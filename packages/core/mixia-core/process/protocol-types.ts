import { z } from 'zod'
import { messageListSchema, messageSchema } from '../schema/message/index.js'
import {
    argsSchema,
    identifier,
    nonempty,
    offsetSchema,
    stringsSchema,
    workspaceId,
} from '../schema/values.js'

/** Validate child agent process roles carried over Node IPC. */
export const roleSchema = z.enum(['kernel', 'worker'])

/** Validate one serialized tool descriptor passed to child agent loops. */
export const toolSchema = z.strictObject({ name: nonempty, description: nonempty, parameters: argsSchema })

/** Validate one task todo item mirrored inside authority snapshots. */
export const todoSchema = z.strictObject({ text: z.string(), tid: z.string(), done: z.boolean() })

/** Validate public worker preset summaries sent once during child initialization. */
export const workerInfoSchema = z.strictObject({
    id: identifier,
    name: identifier,
    description: nonempty,
    model: nonempty,
    skills: stringsSchema,
    supported_abilities: stringsSchema,
})

/** Carries live ability permissions, visible tools, todos and pending approvals from manager to agent. */
export const authoritySchema = z.strictObject({
    abilities: stringsSchema,
    ability_tools: toolSchema.array(),
    todos: todoSchema.array(),
    pending_permissions: stringsSchema,
})

/** Transfers incremental conversation records and recall counters from child to manager for journaling. */
export const conversationDeltaSchema = z.strictObject({
    messages: messageListSchema,
    through: offsetSchema,
    round: offsetSchema,
    requested: offsetSchema,
    instructions: z.string().optional(),
})

/** Seeds or replaces one agent's full conversation state on task assignment or handoff. */
export const conversationStateSchema = z.strictObject({
    messages: messageListSchema,
    pinned: stringsSchema,
    through: offsetSchema,
    round: offsetSchema,
    requested: offsetSchema,
})

const actionSchema = z.strictObject({
    type: z.literal('tool_call'),
    name: nonempty,
    call_id: z.uuid(),
    arguments: z.record(z.string(), z.json()),
})

/** Validate pending ordered syscalls captured when a worker parks cooperatively. */
export const pendingCallsSchema = z.strictObject({
    parent: messageSchema,
    action: actionSchema,
    remaining: actionSchema.array(),
})

/** Validate coded IPC error payloads exchanged between manager and child. */
export const errorDetailSchema = z.strictObject({ code: nonempty, message: z.string() })

/** Validate per-turn token and cost totals reported by a child process. */
export const usageSchema = z.strictObject({
    tokens: offsetSchema,
    cost: z.number().nonnegative().optional(),
})

/** Validate immutable task identity fields attached to one assignment. */
export const taskIdentitySchema = z.strictObject({
    tid: z.uuid(),
    parent_tid: z.uuid().optional(),
    kernel_tid: z.uuid(),
    workspace_id: workspaceId,
    preset: identifier,
    rounds: offsetSchema,
})

/** Typed live authority snapshot pushed from manager to child. */
export type AuthoritySnapshot = z.infer<typeof authoritySchema>

/** Typed incremental conversation sync payload. */
export type ConversationDelta = z.infer<typeof conversationDeltaSchema>

/** Typed pending syscall handoff captured when a worker parks. */
export type PendingCalls = z.infer<typeof pendingCallsSchema>
