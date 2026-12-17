import type { Message, MessageList } from '../schema/message/index.js'
import { check } from '../common.js'

/**
 * Correlate each tool result with its parent message and individual call ID.
 * Results may arrive out of order. Reject unmatched or multiply bundled results.
 */
export function groupMessages(messages: MessageList) {
    const groups: Message[][] = []
    const pending = new Map<string, Message[]>()

    /** Attach one result to its pending action or open a group for a new message. */
    function add(message: Message) {
        const result = message.content[0]
        if (result?.type === 'tool_result') {
            check(message.content.length === 1, 'One result required per tool message')
            const group = pending.get(result.call_id)
            check(group && group[0]?.id === message.reply_to, 'Unmatched tool result')
            group.push(message)
            pending.delete(result.call_id)
            return
        }
        const group = [message]
        groups.push(group)
        message.content
            .filter((block) => block.type === 'tool_call')
            .forEach((call) => pending.set(call.call_id, group))
    }
    messages.forEach(add)
    return groups
}
