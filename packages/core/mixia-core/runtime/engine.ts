import {
    assignmentSchema,
    validate,
    viewDefaults,
    type ReasoningEffort,
    type ViewPolicy,
    type ViewRecord,
} from '../schema.js'
import { check, errorText, isRuntimeError } from '../common.js'
import type {
    Args,
    Assignment,
    AgentFactory,
    Delivery,
    ExecutionLifecycleHooks,
    Limits,
    LogSink,
    MessageList,
    ProcessAgentsConfig,
    ProcessInventory,
} from '../contracts.js'
import { createProcessPool, type InitTemplate } from '../process/pool.js'
import type { AssignMessage, AuthoritySnapshot } from '../process/protocol.js'
import { createTurnGate } from '../process/turn-gate.js'
import { createScheduler } from '../scheduler/admission.js'
import type { Dependencies } from '../scheduler/dependencies.js'
import type { Publish } from '../event/stream.js'
import { terminal, wake, waitForResult, type Registry, type State } from '../task/registry.js'
import { isBatchContextSyscall } from '../syscall/names.js'
import { createTaskCalls } from '../syscall/tasks.js'
import { createInference, type Infer } from './inference.js'
import { createHandler } from './response.js'
import { createActionRunner, createDispatcher, type Call } from './dispatch.js'

/** Supplies process-mode initialization, authority and assignment builders from the host runtime. */
export interface ProcessHooks {
    config: ProcessAgentsConfig
    init: () => InitTemplate
    buildAuthority: (s: State) => AuthoritySnapshot
    buildAssign: (s: State, assignment: string, mailbox: Delivery[]) => AssignMessage
    onLog?: LogSink
}

/** Optional per-task model and reasoning effort overrides passed when spawning a kernel. */
export interface SpawnOverrides {
    model?: string
    reasoning_effort?: ReasoningEffort
}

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
        overrides?: SpawnOverrides,
    ) => Promise<{
        input: Assignment
        workspace: string
        model: string
        history: MessageList
        generation?: Args
    }>
    authorize: (parent: State, input: Assignment) => void
    infer: Infer
    release: (s: State) => void
    call: Call
    execution?: ExecutionLifecycleHooks
    isNonParkable?: (name: string, args: Args) => boolean
    process?: ProcessHooks
}

/** Coordinate task registration, process-owned or embedded loops, cancellation and completion. */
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

    /** Start cancellation of every direct child and return the cleanup promises. */
    const stopChildren = (state: State) => reg.children(state).map((child) => stop(child))

    /** Close live assignments and external execution containers before releasing locks. */
    async function release(s: State) {
        if (!hooks.process) {
            await scheduler.close(s.task.tid)
        }
        await hooks.execution?.onTaskStop?.(s.task.tid, s.execution?.owner)
        hooks.release(s)
    }

    /** Record private diagnostics while exposing only the failure code on the event stream. */
    function failed(s: State, error: unknown) {
        s.task.error = errorText(error)
        s.task.error_code = isRuntimeError(error) ? error.code : 'EXECUTION_FAILED'
        reg.transition(s, 'failed')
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

    let processPool: ReturnType<typeof createProcessPool> | undefined

    /** Route batch context steps to a live child process when active, else use host context handlers. */
    const liveCall: Call = (s, name, args) => {
        const live =
            processPool && isBatchContextSyscall(name)
                ? processPool.contextOpLive(s.task.tid, name, args)
                : undefined
        return live ?? hooks.call(s, name, args)
    }

    if (hooks.process) {
        processPool = createProcessPool({
            config: hooks.process.config,
            limits,
            init: hooks.process.init,
            execution: hooks.execution,
            onLog: hooks.process.onLog,
            bridge: {
                reg,
                limits,
                publish,
                turnGate: createTurnGate(limits),
                sys,
                actionRunner: createActionRunner(reg, sys, liveCall, viewPolicy),
                dispatch: createDispatcher(reg, sys, liveCall, viewPolicy),
                releaseLocks: hooks.release,
                buildAuthority: hooks.process.buildAuthority,
                buildAssign: hooks.process.buildAssign,
                isNonParkable: hooks.isNonParkable,
            },
        })
    }

    const handle = createHandler(reg, sys, hooks.call, scheduler.close, hooks.release, viewPolicy)

    /** Alternate embedded inference and response handling until completion or cancellation. */
    async function runEmbedded(s: State) {
        let finished = false
        while (!finished && !s.controller.signal.aborted) {
            const response = await infer(s)
            s.controller.signal.throwIfAborted()
            finished = await handle(s, response)
        }
    }

    /** Run one task via either isolated kernel/worker process loops or the embedded executor. */
    const run = (s: State) => (processPool ? processPool.run(s) : runEmbedded(s))

    /** Validate capacity and assignment before registering and queuing work. */
    async function spawn(
        input: Assignment,
        workspace: string,
        p?: State,
        prior: MessageList = [],
        through = 0,
        priorViews: readonly ViewRecord[] = [],
        overrides?: SpawnOverrides,
    ) {
        check(!closing, 'Runtime closed', 'CANCELLED')
        reg.capacity(p)
        const init = await hooks.prepare(
            validate(assignmentSchema, input, 'assignment'),
            workspace,
            p,
            overrides,
        )
        check(!closing, 'Runtime closed', 'CANCELLED')
        if (p) {
            p.controller.signal.throwIfAborted()
            reg.capacity(p)
            hooks.authorize(p, init.input)
        }
        const child = reg.add(init.input, init.workspace, init.model, prior, init.history, p, priorViews)
        if (init.generation) {
            child.generation = init.generation
        }
        child.history.state.through = through
        start(child)
        return child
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

    /** Return live kernel and worker process metadata alongside worker pool counts. */
    function processes(): ProcessInventory {
        if (processPool) {
            return processPool.processes()
        }
        return { kernels: [], workers: [], pool: scheduler.workers.status() }
    }

    return {
        /** Stop accepting work, cancel every kernel tree and close all remaining idle worker processes. */
        close() {
            closing ??= Promise.all(
                reg
                    .family()
                    .filter((s) => !s.task.parent_tid)
                    .map((s) => stop(s)),
            )
                .then(() => processPool?.closeIdle())
                .then(() => hooks.execution?.close?.())
                .then(() => undefined)
            return closing
        },
        workers: processPool ? { resize: processPool.resize, status: processPool.status } : scheduler.workers,
        processes,
        /** Push live ability grant/revocation changes to an active child process if running. */
        notifyAuthority: (tid: string) => processPool?.notifyAuthority(tid),
        /** Run manual context compaction inside an active child process when running. */
        compactLive: (tid: string, options: Parameters<NonNullable<typeof processPool>['compactLive']>[1]) =>
            processPool?.compactLive(tid, options),
        /** Switch model or reasoning effort inside an active child process when running. */
        switchModelLive: (tid: string, model: string, generation: Args, compact: boolean) =>
            processPool?.switchModelLive(tid, model, generation, compact),
        spawn,
        stop,
        /** Resolve the current task outcome once it is submitted or terminal. */
        wait: (id: string) => waitForResult(reg.get(id)),
    }
}
