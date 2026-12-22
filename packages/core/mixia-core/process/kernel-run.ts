import type { ExecutionLifecycleHooks, LogSink, ProcessAgentsConfig } from '../contracts.js'
import type { State } from '../task/state.js'
import { runProcessSession, type BridgeContext, type ProcessSession } from './bridge.js'
import { spawnAgentProcess, type ManagedAgentProcess } from './child.js'
import { logProcessSpawn } from './log-pipe.js'
import type { InitMessage } from './protocol.js'
import { awaitReady, buildExecutionContext } from './queue.js'

/** Live kernel child process record owned by the process pool. */
export interface KernelRecord {
    state: State
    proc: ManagedAgentProcess
}

/** Dependencies required to spawn, bridge and tear down one dedicated kernel process. */
export interface RunKernelDeps {
    config: ProcessAgentsConfig
    init: InitMessage
    bridge: BridgeContext
    kernels: Map<string, KernelRecord>
    sessions: Map<string, ProcessSession>
    execution?: ExecutionLifecycleHooks
    onLog?: LogSink
}

/** Run one root kernel task inside its own dedicated kernel child process. */
export async function runKernelProcess(s: State, deps: RunKernelDeps) {
    const proc = spawnAgentProcess(
        deps.config.kernel,
        deps.init,
        deps.config.deadlineMs,
        {
            /** Reject unsolicited frames before the kernel session attaches. */
            onMessage: () => void proc.kill(),
            /** Startup failures propagate through awaitReady. */
            onFailure: () => undefined,
        },
        { onLog: deps.onLog },
    )
    deps.kernels.set(s.task.tid, { state: s, proc })
    logProcessSpawn(deps.onLog, 'kernel', proc.pid, s.task.tid, s.task.kernel_tid, {
        workspace_id: s.task.workspace_id,
    })
    try {
        await awaitReady(proc, s.controller.signal)
        const session = runProcessSession(proc, s, deps.bridge)
        s.execution = buildExecutionContext(s, session.assignment)
        deps.sessions.set(s.task.tid, session)
        const outcome = await session.finished
        deps.sessions.delete(s.task.tid)
        if (outcome.kind === 'failed') {
            throw outcome.error
        }
    } finally {
        deps.sessions.delete(s.task.tid)
        await proc.gracefulClose()
        await deps.execution?.onTaskStop?.(s.task.tid, { kind: 'kernel', tid: s.task.tid })
        deps.kernels.delete(s.task.tid)
    }
}
