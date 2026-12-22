import { z } from 'zod'
import {
    argsSchema,
    check,
    deliverableSchema,
    nonempty,
    offsetSchema,
    reviewSchema,
    runtimeError,
    validate,
} from 'mixia-core'
import type { Response } from 'mixia-core'
const usage = z
    .object({
        input_tokens: offsetSchema.optional(),
        output_tokens: offsetSchema.optional(),
        prompt_tokens: offsetSchema.optional(),
        completion_tokens: offsetSchema.optional(),
        total_tokens: offsetSchema.optional(),
    })
    .nullish()
const fnSchema = z.object({ name: nonempty, arguments: z.string() })
const chatSchema = z.object({
    usage,
    choices: z
        .array(
            z.object({
                message: z.object({
                    content: z.string().nullish(),
                    tool_calls: z.array(z.object({ function: fnSchema })).nullish(),
                }),
            }),
        )
        .min(1),
})
const responsesSchema = z.object({
    usage,
    status: z.literal('completed'),
    output: z.array(
        z.object({
            type: nonempty,
            name: nonempty.optional(),
            arguments: z.string().optional(),
            content: z.array(z.object({ text: z.string().optional() })).optional(),
        }),
    ),
})

/** Extract the assistant text, all returned function calls and usage from a provider reply. */
export function readReply(input: unknown, chat: boolean) {
    if (chat) {
        const data = validate(chatSchema, input, 'chat completion', 'PROVIDER')
        const msg = data.choices[0]!.message
        const fns = (msg.tool_calls ?? []).map((item) => item.function)
        return { fns, text: msg.content, usage: data.usage }
    }
    const data = validate(responsesSchema, input, 'provider response', 'PROVIDER')
    const fns = data.output
        .filter((item) => item.type === 'function_call')
        .map((item) => validate(fnSchema, item, 'function call', 'PROVIDER'))
    const text = data.output
        .filter((item) => item.type === 'message')
        .flatMap((item) => item.content ?? [])
        .map((part) => part.text)
        .join('')
    return { fns, text, usage: data.usage }
}

/** Resolve a returned function name via the wire map or an exact declared logical tool name. */
function resolveLogicalName(rawName: string, names: ReadonlyMap<string, string>): string | undefined {
    const mapped = names.get(rawName)
    if (mapped) {
        return mapped
    }
    return [...names.values()].find((logical) => logical === rawName)
}

/** Decode one wire function call after verifying it against the active tool map. */
function decodeWireCall(
    fn: { name: string; arguments: string },
    names: ReadonlyMap<string, string>,
): Response {
    const logical = resolveLogicalName(fn.name, names)
    check(logical, 'Unrecognized provider function: ' + fn.name, 'PROVIDER')
    return decode(logical, fn.arguments)
}

/** Decode and merge one or more provider function calls into a single core Response. */
export function decodeAll(
    fns: readonly { name: string; arguments: string }[],
    names: ReadonlyMap<string, string>,
): Response {
    const parts = fns.map((fn) => decodeWireCall(fn, names))
    const accept = parts.flatMap((part) => part.accept ?? [])
    const calls = parts.flatMap((part) => part.calls ?? [])
    const deliverable = parts.findLast((part) => part.deliverable !== undefined)?.deliverable
    return {
        ...(accept.length ? { accept } : {}),
        ...(deliverable ? { deliverable } : {}),
        ...(calls.length ? { calls } : {}),
    }
}

/** Parse function arguments and normalize review, submission and ordinary tool decisions. */
export function decode(name: string, raw: string): Response {
    let input: unknown
    try {
        input = JSON.parse(raw)
    } catch {
        throw runtimeError('PROVIDER', 'Invalid function arguments')
    }
    if (name === 'review') {
        return validate(reviewSchema, input, 'review', 'PROVIDER')
    }
    if (name === 'submit') {
        return { deliverable: validate(deliverableSchema, input, 'deliverable', 'PROVIDER') }
    }
    return { calls: [{ name, args: validate(argsSchema, input, 'arguments', 'PROVIDER') }] }
}
