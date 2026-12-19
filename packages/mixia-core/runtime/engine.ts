import { assignmentSchema, validate, viewDefaults, type ViewPolicy, type ViewRecord } from '../schema.js'
import { check, errorText, isRuntimeError } from '../common.js'
import type { Assignment, AgentFactory, Limits, MessageList } from '../contracts.js'
import { createScheduler } from '../scheduler/admission.js'
import type { Dependencies } from '../scheduler/dependencies.js'
import type { Publish } from '../event/stream.js'
import { terminal, wake, waitForResult, type Registry, type State } from '../task/registry.js'
import { createTaskCalls } from '../syscall/tasks.js'
import { createInference, type Infer } from './inference.js'
import { createHandler } from './response.js'
import type { Call } from './dispatch.js'

/**
 * Defines the task services supplied by the host runtime.
 * Preparation precedes registration. Inference assembles the current model view.
 * Release handles completion and cancellation. Call resolves non-task operations.
 */
export interface Hooks {
    prepare: (
        input: Assignment,
        workspace: string,
        parent?: State,
    ) => Promise<{ input: Assignment; workspace: string; model: string; history: MessageList }>
    authorize: (parent: State, input: Assignment) => void
    infer: Infer
    release: (s: State) => void
    call: Call
}

/** Coordinate task registration, inference rounds, cancellation and completion. */
export function createEngine(
    reg: Registry,
    limits: Limits,
    publish: Publish,
    open: AgentFactory,
    dependencies: Dependencies,
    hooks: Hooks,
    viewPolicy: ViewPolicy = viewDefaults,
) {
    const scheduler = createScheduler(limits, open, (s, error) => void stop(s, error))
    const infer = createInference(reg, limits, publish, scheduler, hooks.infer)
    let closing: Promise<void> | undefined

    /** Close live assignments before publishing outcomes or releasing locks. */
    async function release(s: State) {
        await scheduler.close(s.task.tid)
        hooks.release(s)
    }

    /** Start cancellation of every direct child and return the cleanup promises. */
    const stopChildren = (state: State) => reg.children(state).map((child) => stop(child))

    /** Validate capacity and assignment before registering and queuing work. */
    async function spawn(
        input: Assignment,
        workspace: string,
        p?: State,
        prior: MessageList = [],
        through = 0,
        priorViews: readonly ViewRecord[] = [],
    ) {
        check(!closing, 'Runtime closed', 'CANCELLED')
        reg.capacity(p)
        const init = await hooks.prepare(validate(assignmentSchema, input, 'assignment'), workspace, p)
        check(!closing, 'Runtime closed', 'CANCELLED')
        if (p) {
            p.controller.signal.throwIfAborted()
            reg.capacity(p)
            hooks.authorize(p, init.input)
        }
        const child = reg.add(init.input, init.workspace, init.model, prior, init.history, p, priorViews)
        child.history.state.through = through
        start(child)
        return child
    }

    /** Abort a task tree and release resources only once outstanding work stops. */
    function stop(s: State, fault?: Error): Promise<void> {
        if (terminal(s)) {
            return Promise.resolve()
        }
        if (s.stopping) {
            return s.stopping
        }
        if (!fault) {
            reg.transition(s, 'cancelling')
        }
        s.controller.abort()
        wake(s)
        s.stopping = Promise.all([s.job, ...stopChildren(s)]).then(async () => {
            await release(s)
            if (fault) {
                return failed(s, fault)
            }
            reg.transition(s, 'cancelled')
        })
        return s.stopping
    }
    const sys = createTaskCalls(
        reg,
        publish,
        start,
        stop,
        (input, p) => spawn(input, p.task.workspace_id, p),
        dependencies,
    )

    /** Record private diagnostics while exposing only the failure code on the event stream. */
    function failed(s: State, error: unknown) {
        s.task.error = errorText(error)
        s.task.error_code = isRuntimeError(error) ? error.code : 'EXECUTION_FAILED'
        reg.transition(s, 'failed')
    }

    /** Queue a new or revised task and settle failures after its children stop. */
    function start(s: State) {
        reg.transition(s, 'queued')
        s.job = run(s).catch(async (error) => {
            if (s.controller.signal.aborted) {
                return
            }
            await Promise.all(stopChildren(s))
            await release(s)
            if (!s.controller.signal.aborted) {
                failed(s, error)
            }
        })
    }

    const handle = createHandler(reg, sys, hooks.call, scheduler.close, hooks.release, viewPolicy)

    /** Alternate inference and response handling until completion or cancellation. */
    async function run(s: State) {
        let finished = false
        while (!finished && !s.controller.signal.aborted) {
            const response = await infer(s)
            s.controller.signal.throwIfAborted()
            finished = await handle(s, response)
        }
    }
    return {
        /** Stop accepting work and await every kernel tree, including outstanding retirements. */
        close() {
            closing ??= Promise.all(
                reg
                    .family()
                    .filter((s) => !s.task.parent_tid)
                    .map((s) => stop(s)),
            ).then(() => undefined)
            return closing
        },
        workers: scheduler.workers,
        spawn,
        stop,
        /** Resolve the current task outcome once it is submitted or terminal. */
        wait: (id: string) => waitForResult(reg.get(id)),
    }
}
