import { deliverableSchema } from '../schema/task.js'
import type { Response, Message, MessageContent } from '../contracts.js'
import { createMessage, jsonValue, textBlock } from './create.js'
import { uuid } from '../common.js'
import { z } from 'zod'

/** Identifies one tool request within an assistant message by its runtime-issued call ID. */
export type Action = Extract<MessageContent, { type: 'tool_call' }>

/** Normalize a response into immutable blocks and return matching actions for dispatch. */
export function modelMessage(tid: string, model: string, response: Response) {
    const blocks: MessageContent[] = []
    if (response.content !== undefined) {
        blocks.push(textBlock(response.content))
    }
    if (response.accept) {
        blocks.push({ type: 'text', text: JSON.stringify({ accept: response.accept }) })
    }
    const calls: Action[] = (response.calls ?? []).map((c) => ({
        type: 'tool_call',
        name: c.name,
        call_id: uuid(),
        arguments: z.record(z.string(), z.json()).parse(c.args),
    }))
    blocks.push(...calls)
    if (response.deliverable) {
        blocks.push({ type: 'deliverable', value: deliverableSchema.parse(response.deliverable) })
    }
    if (!blocks.length) {
        blocks.push(textBlock(''))
    }
    const message = createMessage({
        role: 'assistant',
        sender: { type: 'agent', tid },
        content: blocks,
        metadata: { model, ...response.usage },
    })
    return { message, calls }
}

/** Pair a success or error with its parent action and record the grants required for recall. */
export function toolMessage(
    parent: Message,
    call: Action,
    grants: string[],
    value: unknown,
    error?: { code: string; message: string },
) {
    const result = error ? { success: false, error } : { success: true, result: jsonValue(value) }
    return createMessage({
        role: 'tool',
        sender: { type: 'tool', name: call.name },
        reply_to: parent.id,
        content: [{ type: 'tool_result', call_id: call.call_id, ...result }],
        metadata: { required_abilities: grants },
    })
}
