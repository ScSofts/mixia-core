import type { Conversation } from '../context/history.js'
import type { ViewStore } from '../context/view/store.js'
import { TERMINAL_TASK_STATUSES } from '../schema/task.js'
import { notifyAll } from '../shared/values.js'
import type { Task, Delivery, TaskStatus, ExecutionContext, Args } from '../contracts.js'

/**
 * Holds the private mutable execution state of one task.
 * Mailbox, history and tool results must stay out of public task reports.
 * The task controller cancels all work. The operation controller also handles revocation.
 * Listeners coordinate waiting, submission, mail delivery and terminal cleanup.
 */
export interface State {
    task: Task
    model: string
    generation?: Args
    controller: AbortController
    children: Set<string>
    inbox: Delivery[]
    history: Conversation
    views: ViewStore
    resultGrants?: string[]
    saveInstructions?: (value: string) => void
    results: unknown[]
    listeners: Set<() => void>
    job?: Promise<void>
    stopping?: Promise<void>
    operation?: { controller: AbortController; abilities: readonly string[] }
    execution?: ExecutionContext
    activeExecutions?: number
    todos: { text: string; tid: string; done: boolean }[]
}

const terminalStatusSet = new Set<string>(TERMINAL_TASK_STATUSES)

/** Determine whether a status permanently closes a task. */
export const completed = (status: TaskStatus) => terminalStatusSet.has(status)

/** Check whether the current task can no longer accept revisions. */
export const terminal = (s: State) => completed(s.task.status)

/** Treat submission as observable completion while allowing later revision. */
export const ready = (s: State) => terminal(s) || s.task.status === 'submitted'

/** Recheck all conditions currently waiting on this task. */
export function wake(s: State) {
    notifyAll(s.listeners)
}

/** Wait until a condition holds or interruptible work is cancelled. */
export function until(s: State, condition: () => boolean, interruptible = true) {
    return new Promise<void>((resolve) => {
        /** Unregister and resume the waiter when its condition or cancellation permits. */
        function notify() {
            if (!condition() && !(interruptible && s.controller.signal.aborted)) {
                return
            }
            s.listeners.delete(notify)
            resolve()
        }
        s.listeners.add(notify)
        notify()
    })
}

/** Copy the outcome fields required for a parent review or host wait. */
export function result({ task }: State) {
    const { tid, status, deliverable, error, error_code } = task
    return structuredClone({ tid, status, deliverable, error, error_code })
}

/** Wait through cancellation cleanup until the task is submitted or closed. */
export async function waitForResult(state: State) {
    await until(state, () => ready(state), false)
    return result(state)
}

/** Sum recorded token and cost totals across the supplied tasks. */
export function usage(tasks: readonly Pick<Task, 'tokens' | 'cost'>[]) {
    return tasks.reduce(
        (total, task) => ({ tokens: total.tokens + task.tokens, cost: total.cost + task.cost }),
        { tokens: 0, cost: 0 },
    )
}
