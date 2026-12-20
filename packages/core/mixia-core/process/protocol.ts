import { z } from 'zod'
import { check } from '../common.js'
import { LOG_LEVELS } from '../contracts/log.js'
import { compactOptionsSchema, compactResultSchema, contextSchema } from '../schema/context.js'
import { deliverySchema, messageListSchema, messageSchema } from '../schema/message/index.js'
import { presetSchema, skillSchema } from '../schema/settings.js'
import { deliverableSchema } from '../schema/task.js'
import {
    argsSchema,
    identifier,
    nonempty,
    offsetSchema,
    stringsSchema,
    workspaceId,
} from '../schema/values.js'
import { BATCH_CONTEXT_SYSCALLS } from '../syscall/names.js'

const roleSchema = z.enum(['kernel', 'worker'])
const toolSchema = z.strictObject({ name: nonempty, description: nonempty, parameters: argsSchema })
const todoSchema = z.strictObject({ text: z.string(), tid: z.string(), done: z.boolean() })
const workerInfoSchema = z.strictObject({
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

const pendingCallsSchema = z.strictObject({
    parent: messageSchema,
    action: actionSchema,
    remaining: actionSchema.array(),
})

const errorDetailSchema = z.strictObject({ code: nonempty, message: z.string() })
const usageSchema = z.strictObject({ tokens: offsetSchema, cost: z.number().nonnegative().optional() })

const taskIdentitySchema = z.strictObject({
    tid: z.uuid(),
    parent_tid: z.uuid().optional(),
    kernel_tid: z.uuid(),
    workspace_id: workspaceId,
    preset: identifier,
    rounds: offsetSchema,
})

/** Validates all control messages sent from the runtime manager to a kernel or worker child process. */
export const hostMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('init'),
        role: roleSchema,
        settings: z.unknown(),
        context: contextSchema.optional(),
        contextChars: z.int().positive(),
        workers: workerInfoSchema.array(),
        available: stringsSchema,
        skills: skillSchema.array(),
    }),
    z.strictObject({
        type: z.literal('assign'),
        assignment: z.uuid(),
        role: roleSchema,
        task: taskIdentitySchema,
        model: nonempty,
        generation: argsSchema,
        preset: presetSchema,
        tools: toolSchema.array(),
        authority: authoritySchema,
        conversation: conversationStateSchema,
        mailbox: deliverySchema.array(),
    }),
    z.strictObject({
        type: z.literal('turn_ready'),
        assignment: z.uuid(),
        turn: z.uuid(),
        rounds: offsetSchema,
        authority: authoritySchema,
        mailbox: deliverySchema.array(),
    }),
    z.strictObject({
        type: z.literal('turn_yield'),
        assignment: z.uuid(),
        turn: z.uuid(),
    }),
    z.strictObject({
        type: z.literal('turn_ack'),
        assignment: z.uuid(),
        turn: z.uuid(),
        error: errorDetailSchema.optional(),
    }),
    z.strictObject({
        type: z.literal('accept_result'),
        assignment: z.uuid(),
        req: z.uuid(),
        ok: z.boolean(),
        error: errorDetailSchema.optional(),
    }),
    z.strictObject({
        type: z.literal('syscall_result'),
        assignment: z.uuid(),
        req: z.uuid(),
        ok: z.boolean(),
        result: z.unknown().optional(),
        grants: stringsSchema.optional(),
        error: errorDetailSchema.optional(),
        authority: authoritySchema.optional(),
    }),
    z.strictObject({
        type: z.literal('submit_result'),
        assignment: z.uuid(),
        req: z.uuid(),
        accepted: z.boolean(),
        error: errorDetailSchema.optional(),
        mailbox: deliverySchema.array().optional(),
    }),
    z.strictObject({
        type: z.literal('park'),
        assignment: z.uuid(),
    }),
    z.strictObject({
        type: z.literal('compact'),
        assignment: z.uuid(),
        req: z.uuid(),
        options: compactOptionsSchema,
    }),
    z.strictObject({
        type: z.literal('context_op'),
        assignment: z.uuid(),
        req: z.uuid(),
        name: z.enum(BATCH_CONTEXT_SYSCALLS),
        args: argsSchema,
    }),
    z.strictObject({
        type: z.literal('abilities_update'),
        assignment: z.uuid(),
        authority: authoritySchema,
    }),
    z.strictObject({
        type: z.literal('shutdown'),
    }),
])

/** Validates all messages sent from a kernel or worker child process back to the runtime manager. */
export const childMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('ready'),
        role: roleSchema,
    }),
    z.strictObject({
        type: z.literal('turn_start'),
        assignment: z.uuid(),
        turn: z.uuid(),
    }),
    z.strictObject({
        type: z.literal('turn_end'),
        assignment: z.uuid(),
        turn: z.uuid(),
        usage: usageSchema.optional(),
        delta: conversationDeltaSchema,
    }),
    z.strictObject({
        type: z.literal('accept'),
        assignment: z.uuid(),
        req: z.uuid(),
        tids: stringsSchema,
    }),
    z.strictObject({
        type: z.literal('syscall'),
        assignment: z.uuid(),
        req: z.uuid(),
        call_id: z.uuid(),
        name: nonempty,
        args: argsSchema,
        delta: conversationDeltaSchema,
    }),
    z.strictObject({
        type: z.literal('submit'),
        assignment: z.uuid(),
        req: z.uuid(),
        deliverable: deliverableSchema,
        delta: conversationDeltaSchema,
    }),
    z.strictObject({
        type: z.literal('idle'),
        assignment: z.uuid(),
        delta: conversationDeltaSchema,
    }),
    z.strictObject({
        type: z.literal('parked'),
        assignment: z.uuid(),
        delta: conversationDeltaSchema,
        pending: pendingCallsSchema.optional(),
    }),
    z.strictObject({
        type: z.literal('compact_result'),
        assignment: z.uuid(),
        req: z.uuid(),
        ok: z.boolean(),
        result: z.union([compactResultSchema, z.unknown()]).optional(),
        through: offsetSchema.optional(),
        error: errorDetailSchema.optional(),
    }),
    z.strictObject({
        type: z.literal('failed'),
        assignment: z.uuid().optional(),
        code: z.enum(['PROVIDER', 'AGENT_FAILED', 'LIMIT', 'AGENT_PROTOCOL']),
        message: z.string().optional(),
        delta: conversationDeltaSchema.optional(),
    }),
    z.strictObject({
        type: z.literal('log'),
        level: z.enum(LOG_LEVELS),
        source: nonempty,
        message: z.string(),
        assignment: z.uuid().optional(),
        tid: z.uuid().optional(),
        kernel_tid: z.uuid().optional(),
        code: nonempty.optional(),
        data: argsSchema.optional(),
    }),
])

/** Typed union of manager-to-child IPC messages. */
export type HostMessage = z.infer<typeof hostMessageSchema>

/** Typed union of child-to-manager IPC messages. */
export type ChildMessage = z.infer<typeof childMessageSchema>

/** Typed live authority snapshot pushed from manager to child. */
export type AuthoritySnapshot = z.infer<typeof authoritySchema>

/** Typed incremental conversation sync payload. */
export type ConversationDelta = z.infer<typeof conversationDeltaSchema>

/** Typed assignment payload replacing a worker's or seeding a kernel's context and permissions. */
export type AssignMessage = Extract<HostMessage, { type: 'assign' }>

/** Typed static initialization payload delivered once when a child process starts. */
export type InitMessage = Extract<HostMessage, { type: 'init' }>

/** Typed pending syscall handoff captured when a worker parks. */
export type PendingCalls = z.infer<typeof pendingCallsSchema>

const maximum = 16 * 1024 * 1024

/** Serialize private IPC separately from JSON-RPC and limit each message to 16 MiB. */
export function encode(value: HostMessage | ChildMessage) {
    const message = JSON.stringify(value)
    check(Buffer.byteLength(message) <= maximum, 'Agent message too large', 'LIMIT')
    return message
}

/** Reject invalid frames before interpreting message fields. */
export function decode(value: unknown): unknown {
    check(
        typeof value === 'string' && Buffer.byteLength(value) <= maximum,
        'Invalid agent message',
        'AGENT_PROTOCOL',
    )
    return JSON.parse(value)
}
