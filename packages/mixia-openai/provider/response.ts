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
                    tool_calls: z
                        .array(z.object({ function: fnSchema }))
                        .max(1)
                        .nullish(),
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

/** Extract the assistant text, optional single function call and usage from a provider reply. */
export function readReply(input: unknown, chat: boolean) {
    if (chat) {
        const data = validate(chatSchema, input, 'chat completion', 'PROVIDER')
        const msg = data.choices[0]!.message
        return { fn: msg.tool_calls?.[0]?.function, text: msg.content, usage: data.usage }
    }
    const data = validate(responsesSchema, input, 'provider response', 'PROVIDER')
    const calls = data.output.filter((item) => item.type === 'function_call')
    check(calls.length <= 1, 'Expected one function call', 'PROVIDER')
    const fn = calls.length ? validate(fnSchema, calls[0], 'function call', 'PROVIDER') : undefined
    const text = data.output
        .filter((item) => item.type === 'message')
        .flatMap((item) => item.content ?? [])
        .map((part) => part.text)
        .join('')
    return { fn, text, usage: data.usage }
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
