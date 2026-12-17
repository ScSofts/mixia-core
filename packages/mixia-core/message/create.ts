import { z } from 'zod'
import { uuid } from '../common.js'
import { validate } from '../schema/values.js'
import {
    messageSchema,
    deliverySchema,
    type Message,
    type MessageContent,
    type MessageSender,
} from '../schema/message/index.js'

/** Freeze nested message blocks and metadata so callers cannot rewrite the conversation. */
function freeze<T>(value: T): T {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freeze)
        Object.freeze(value)
    }
    return value
}

/** Generate the message ID and timestamp, validate role and origin, and freeze the result. */
export function createMessage(input: Omit<Message, 'id' | 'created_at'>): Message {
    return freeze(validate(messageSchema, { ...input, id: uuid(), created_at: Date.now() }, 'message'))
}

/** Wrap plain text as a typed conversation block. */
export const textBlock = (text: string): MessageContent => ({ type: 'text', text })

/** Construct runtime-authored instructions for the current model request. */
export const systemMessage = (text: string) =>
    createMessage({ role: 'system', sender: { type: 'runtime' }, content: [textBlock(text)] })

/** Represent user input or an explicitly identified sender's text. */
export const userMessage = (text: string, sender: MessageSender = { type: 'user' }) =>
    createMessage({ role: 'user', sender, content: [textBlock(text)] })

/** Address a message to one task with a timestamp separate from its creation time. */
export const delivery = (to: string, message: Message) =>
    validate(deliverySchema, { to, message, delivered_at: Date.now() }, 'delivery')

/** Normalize a tool's return value to the JSON data persisted in history. */
export const jsonValue = (value: unknown) => z.json().parse(JSON.parse(JSON.stringify(value ?? null)))
