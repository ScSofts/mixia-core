import type { Message, Response } from '../contracts.js'
import type { Action } from '../message/model.js'
import { check } from '../common.js'
import { terminal, type Registry, type State } from '../task/registry.js'
import type { createTaskCalls } from '../syscall/tasks.js'
import { viewDefaults, type ViewPolicy } from '../schema/context.js'
import { failure, feedback } from './feedback.js'
import { createDispatcher, type Call } from './dispatch.js'

/** Pairs a model decision with the recorded assistant message and its individual call IDs. */
type Reply = Omit<Response, 'calls'> & { message: Message; calls: Action[] }
type TaskCalls = ReturnType<typeof createTaskCalls>

/** Choose an explicit deliverable or turn a kernel's closing text into a report. */
function submission(s: State, response: Reply) {
    if (response.deliverable) {
        return response.deliverable
    }
    if (s.task.parent_tid || !response.content) {
        return
    }
    return { summary: response.content, artifacts: [], verification: [], remaining_issues: [] }
}

/** Handle child review, tool dispatch and final submission for a model decision. */
export function createHandler(
    reg: Registry,
    sys: TaskCalls,
    call: Call,
    close: (tid: string) => Promise<void>,
    release: (s: State) => void,
    viewPolicy: ViewPolicy = viewDefaults,
) {
    const dispatch = createDispatcher(reg, sys, call, viewPolicy)

    /** Return true only once the task can release resources and exit inference. */
    async function apply(s: State, response: Reply) {
        if (response.accept) {
            sys.accept(s, response.accept)
            feedback(s, { accepted: response.accept })
        }
        if (response.calls?.length) {
            await dispatch(s, response.message, response.calls)
            return false
        }
        if (s.inbox.length) {
            return false
        }
        const deliverable = submission(s, response)
        if (!deliverable && response.accept?.length) {
            return false
        }
        check(deliverable, 'Submit a structured deliverable')
        check(reg.children(s).every(terminal), 'Resolve all children before completion')
        await close(s.task.tid)
        s.controller.signal.throwIfAborted()
        if (s.inbox.length) {
            return false
        }
        // Mail during process teardown keeps the task and its explicit locks alive.
        release(s)
        s.task.deliverable = deliverable
        reg.transition(s, s.task.parent_tid ? 'submitted' : 'accepted')
        return true
    }

    /** Turn recoverable decision errors into feedback while propagating cancellation. */
    return async (s: State, response: Reply) => {
        try {
            return await apply(s, response)
        } catch (error) {
            s.controller.signal.throwIfAborted()
            const reason = failure(error)
            feedback(s, { code: reason.code, error: reason.message })
            return false
        }
    }
}
