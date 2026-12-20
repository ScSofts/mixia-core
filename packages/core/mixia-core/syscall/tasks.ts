import { userMessage, delivery } from '../message/create.js'
import { assignmentSchema, validate } from '../schema.js'
import type { Args, Assignment } from '../contracts.js'
import type { Registry, State } from '../task/registry.js'
import { ready, result, terminal, until, wake } from '../task/registry.js'
import { check, string, strings } from '../common.js'
import type { Dependencies } from '../scheduler/dependencies.js'
import type { Publish } from '../event/stream.js'

/** Bind delegation, review, messaging and waiting to the caller's task tree. */
export function createTaskCalls(
    reg: Registry,
    publish: Publish,
    start: (s: State) => void,
    stop: (s: State) => Promise<void>,
    spawn: (a: Assignment, p: State) => Promise<State>,
    dependencies: Dependencies,
) {
    /** Deliver mail to a parent or direct child and reopen a submitted child for revision. */
    function send(s: State, tid: string, prompt: string) {
        const target = tid === s.task.parent_tid ? reg.get(tid) : reg.child(s, tid)
        check(!terminal(target) && !target.controller.signal.aborted, 'Task closed')
        target.inbox.push(delivery(tid, userMessage(prompt, { type: 'agent', tid: s.task.tid })))
        publish({ type: 'message_sent', tid: s.task.tid, target: tid })
        if (target.task.status === 'submitted') {
            delete target.task.deliverable
            start(target)
        }
        wake(target)
    }

    /** Validate every submitted child before accepting any and completing its tracked TODO. */
    function accept(s: State, tids: readonly string[]) {
        const children = [...new Set(tids)].map((tid) => reg.child(s, tid))
        check(
            children.every((c) => c.task.status === 'submitted'),
            'Review requires submitted children',
        )
        children.forEach((child) => reg.transition(child, 'accepted'))
        const accepted = new Set(tids)
        s.todos = s.todos.map((item) => (accepted.has(item.tid) ? { ...item, done: true } : item))
    }
    const calls: Record<string, (s: State, a: Args) => unknown> = {
        /** Return a detached copy of the coordinating kernel's checklist. */
        todos(s) {
            return structuredClone(s.todos)
        },
        /** Delegate a child and track the new work item for a kernel. */
        async spawn(s, a) {
            const child = await spawn(validate(assignmentSchema, a, 'spawn'), s)
            if (!s.task.parent_tid) {
                s.todos.push({ text: child.task.prompt, tid: child.task.tid, done: false })
            }
            return { tid: child.task.tid }
        },
        /** Cancel a direct child and wait for cleanup. */
        kill: (s, a) => stop(reg.child(s, string(a.tid))),
        /** Resolve the address and prompt for an inter-agent message. */
        send: (s, a) => send(s, string(a.tid), string(a.prompt)),
        /** Wait for the requested children or return early when the caller receives mail. */
        async wait(s, a) {
            const children = strings(a.tids).map((id) => reg.child(s, id))
            check(children.length && (a.mode === 'any' || a.mode === 'all'), 'Specify children and wait mode')

            /** Apply the requested any-child or all-children readiness condition. */
            const done = () => (a.mode === 'all' ? children.every(ready) : children.some(ready))
            // Mail must be processed before resuming a blocked wait (e.g. to grant access).
            const pending = children.filter((child) => !ready(child)).map((child) => child.task.tid)
            const clear =
                done() || s.inbox.length ? undefined : dependencies.wait(s.task.tid, pending, a.mode, true)
            try {
                await until(s, () => done() || !!s.inbox.length)
            } finally {
                clear?.()
            }
            return done() ? children.filter(ready).map(result) : { interrupted: 'mail' }
        },
    }
    return { calls, accept, send }
}
