import { z } from 'zod'
import { check } from '../common.js'
import { LOG_LEVELS } from '../contracts/log.js'
import { compactOptionsSchema, compactResultSchema, contextSchema } from '../schema/context.js'
import { deliverySchema } from '../schema/message/index.js'
import { modelProfileSchema } from '../schema/model.js'
import { presetSchema, skillSchema } from '../schema/settings.js'
import { deliverableSchema } from '../schema/task.js'
import { argsSchema, nonempty, offsetSchema, stringsSchema } from '../schema/values.js'
import { BATCH_CONTEXT_SYSCALLS } from '../syscall/names.js'
import {
    authoritySchema,
    conversationDeltaSchema,
    conversationStateSchema,
    errorDetailSchema,
    pendingCallsSchema,
    roleSchema,
    taskIdentitySchema,
    toolSchema,
    usageSchema,
    workerInfoSchema,
} from './protocol-types.js'

/** Re-export shared IPC sub-schemas and types for runtime bridge and child modules. */
export {
    authoritySchema,
    conversationDeltaSchema,
    conversationStateSchema,
    type AuthoritySnapshot,
    type ConversationDelta,
    type PendingCalls,
} from './protocol-types.js'

/** Validates all control messages sent from the runtime manager to a kernel or worker child process. */
export const hostMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('init'),
        role: roleSchema,
        settings: z.unknown(),
        context: contextSchema.optional(),
        contextChars: z.int().positive(),
        modelProfiles: z.record(nonempty, modelProfileSchema).optional(),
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
        preset: presetSchema.extend({ system_prompt: z.string() }),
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
        type: z.literal('model_switch'),
        assignment: z.uuid(),
        req: z.uuid(),
        model: nonempty,
        generation: argsSchema,
        compact: z.boolean(),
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

/** Typed assignment payload replacing a worker's or seeding a kernel's context and permissions. */
export type AssignMessage = Extract<HostMessage, { type: 'assign' }>

/** Typed static initialization payload delivered once when a child process starts. */
export type InitMessage = Extract<HostMessage, { type: 'init' }>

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
