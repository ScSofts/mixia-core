import { check } from '../../common.js'
import type { Message } from '../../contracts.js'
import { createMessage } from '../../message/create.js'
import type { Budget } from '../budget.js'

/** Shorten the result payload while preserving the call ID and success or failure. */
function abridge(m: Message, limit: number) {
    const block = m.content[0]
    if (block?.type !== 'tool_result') {
        return m
    }
    const excerpt = JSON.stringify(block.success ? block.result : block.error).slice(0, limit)
    const result = block.success
        ? { success: true, result: { excerpt, message_id: m.id } }
        : { success: false, error: { code: block.error!.code, message: excerpt } }
    return createMessage({
        role: 'tool',
        sender: m.sender,
        reply_to: m.reply_to,
        content: [{ type: 'tool_result', call_id: block.call_id, ...result }],
    })
}

/** Try short tool excerpts before falling back to references for the whole exchange. */
export function reduceLast(group: Message[], room: number, budget: Budget) {
    const shortened = group.map((m) => abridge(m, 256))
    if (budget.total(shortened) <= room) {
        return shortened
    }
    const refs = group.map((m) => ({ type: 'reference' as const, message_id: m.id, description: m.role }))
    const reference = createMessage({ role: 'user', sender: { type: 'runtime' }, content: refs })
    check(budget.cost(reference) <= room, 'Current exchange cannot fit in context', 'LIMIT')
    return [reference]
}
