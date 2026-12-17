import type { Message, MessageContent, MessageList } from 'mixia-core'

/** Preserve plain text and encode structured blocks that require a textual representation. */
function render(block: MessageContent) {
    if (block.type === 'text') {
        return block.text
    }
    return JSON.stringify(block)
}

/**
 * Convert internal messages into Chat Completions or Responses inputs.
 * Pair only available tool names and resolved call IDs. Unmatched history remains text.
 */
export function providerMessages(messages: MessageList, chat: boolean, names: Map<string, string>) {
    const functions = new Map(Array.from(names, ([wire, name]) => [name, wire]))
    const resolved = new Set(
        messages.flatMap((m) => m.content.filter((b) => b.type === 'tool_result').map((b) => b.call_id)),
    )
    const active = new Set<string>()

    /** Map one message to its wire entries and track call IDs awaiting output. */
    function convert(message: Message): unknown[] {
        const { role, content } = message
        const result = content[0]
        if (result?.type === 'tool_result' && active.has(result.call_id)) {
            const value = JSON.stringify(result.success ? result.result : result.error)
            return [
                chat
                    ? { role: 'tool', tool_call_id: result.call_id, content: value }
                    : { type: 'function_call_output', call_id: result.call_id, output: value },
            ]
        }
        const calls = content.filter(
            (b) => b.type === 'tool_call' && resolved.has(b.call_id) && functions.has(b.name),
        )
        const ids = new Set(calls.map((b) => (b.type === 'tool_call' ? b.call_id : '')))
        const text = content
            .filter((b) => b.type !== 'tool_call' || !ids.has(b.call_id))
            .map(render)
            .join('\n')
        if (role === 'user' && message.sender.type === 'agent') {
            return [{ role, content: JSON.stringify({ from: message.sender.tid, content: text }) }]
        }
        if (!calls.length) {
            return [{ role: role === 'tool' ? 'user' : role, content: text }]
        }
        const actions = calls
            .filter((b) => b.type === 'tool_call')
            .map((b) => {
                active.add(b.call_id)
                const fn = { name: functions.get(b.name)!, arguments: JSON.stringify(b.arguments) }
                return chat
                    ? { type: 'function', id: b.call_id, function: fn }
                    : { type: 'function_call', call_id: b.call_id, ...fn }
            })
        if (chat) {
            return [{ role, content: text || null, tool_calls: actions }]
        }
        return [...(text ? [{ role, content: text }] : []), ...actions]
    }
    return messages.flatMap(convert)
}
