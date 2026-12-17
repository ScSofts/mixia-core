import { messageListSchema } from '../schema/message/index.js'
import { modelMessage } from '../message/model.js'
import type { Executor, Inference, Limits } from '../contracts.js'
import type { Publish } from '../event/stream.js'
import type { Registry, State } from '../task/registry.js'
import { usage } from '../task/state.js'
import { check } from '../common.js'
import { responseSchema, validate } from '../schema.js'
import { createScheduler } from '../scheduler/queue.js'

/** Builds the model input that depends on current authority and private task state. */
export type Infer = (state: State) => Pick<Inference, 'messages' | 'tools' | 'generation'>

/** Schedule cancellable model requests and account for cumulative usage. */
export function createInference(
    reg: Registry,
    limits: Limits,
    publish: Publish,
    execute: Executor,
    infer: Infer,
) {
    const acquire = createScheduler(limits)

    /** Enforce spending limits across the entire kernel tree. */
    function budget(s: State) {
        const { tokens, cost } = usage(reg.family(s.task.kernel_tid).map((item) => item.task))
        check(tokens < limits.tokens && cost < limits.cost, 'Kernel budget exhausted', 'LIMIT')
    }

    /** Drain ordered mail into private history and announce only sender identities. */
    function receive(s: State) {
        const mailbox = s.inbox.splice(0)
        mailbox.forEach((msg) => {
            publish({
                type: 'message_received',
                tid: s.task.tid,
                target: msg.message.sender.type === 'agent' ? msg.message.sender.tid : 'runtime',
            })
            s.history.append(msg.message)
        })
        return mailbox
    }

    /** Hold one inference slot through the provider call and release it on every exit. */
    return async (s: State) => {
        const {
            task,
            controller: { signal },
        } = s
        check(++task.rounds <= limits.rounds, 'Round limit exceeded', 'LIMIT')
        const release = await acquire(s.model, signal)
        try {
            signal.throwIfAborted()
            budget(s)
            reg.transition(s, 'running')
            const mailbox = receive(s)
            const inference = infer(s)
            const response = validate(
                responseSchema,
                await execute({
                    ...structuredClone(inference),
                    messages: messageListSchema.parse(inference.messages),
                    model: s.model,
                    signal,
                    task: structuredClone(task),
                    mailbox: structuredClone(mailbox),
                    results: s.results.splice(0),
                }),
                'model response',
                'PROVIDER',
            )
            signal.throwIfAborted()
            const { usage } = response
            task.tokens += usage?.tokens ?? 0
            task.cost += usage?.cost ?? 0
            budget(s)
            const { message, calls } = modelMessage(task.tid, s.model, response)
            s.history.append(message)
            return { ...response, message, calls }
        } finally {
            release()
        }
    }
}
