import type { Message } from '../contracts.js'
import { userMessage } from '../message/create.js'
import { errorText, isRuntimeError } from '../common.js'
import type { State } from '../task/state.js'
import { toolMessage, type Action } from '../message/model.js'
import { z } from 'zod'

/** Preserve runtime error codes and redact system error details. */
export function failure(error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return {
        code: code ?? 'INVALID',
        message: code && !isRuntimeError(error) ? 'Operation failed: ' + code : errorText(error),
    }
}

/** Deliver a runtime notice to the next executor round and private history. */
export function feedback(s: State, value: unknown) {
    s.results.push(value)
    s.history.append(userMessage(JSON.stringify(value), { type: 'runtime' }))
}

/** Pair results with calls. Keep recalled text for one round and journal its reference. */
export function recordResult(s: State, parent: Message, action: Action, result: unknown) {
    const grants = s.resultGrants ?? []
    const message = toolMessage(parent, action, grants, result)
    if (action.name === 'context-read') {
        const page = z.object({ message_id: z.uuid() }).parse(result)
        const reference = toolMessage(parent, action, grants, {
            reference: page.message_id,
            offset: action.arguments.offset,
        })
        s.history.append(reference)
        s.history.transient.set(reference.id, { ...message, id: reference.id })
    } else {
        s.history.append(message)
    }
    s.results.push({ name: action.name, result })
}

/** Record the failed call and queue its error for the next round. */
export function recordError(s: State, parent: Message, action: Action, error: unknown) {
    const reason = failure(error)
    s.history.append(toolMessage(parent, action, s.resultGrants ?? [], null, reason))
    s.results.push({ code: reason.code, error: reason.message })
}
