import type { Assignment, Task, MessageList } from '../contracts.js'
import type { State } from './state.js'
import { uuid } from '../common.js'
import { createConversation } from '../context/history.js'
import { createViewStore } from '../context/view/store.js'
import { viewDefaults, type ViewRecord } from '../schema/context.js'
import type { createArchive } from '../runtime/archive.js'

/** Allocate private task state, inherit the kernel ID and open the task's journals. */
export function initialize(
    input: Assignment,
    workspace_id: string,
    model: string,
    prior: MessageList,
    assignment: MessageList,
    p?: State,
    archive?: ReturnType<typeof createArchive>,
    maxStoreBytes: number = viewDefaults.max_store_bytes,
    priorViews: readonly ViewRecord[] = [],
) {
    const tid = uuid()
    const task: Task = {
        tid,
        parent_tid: p?.task.tid,
        kernel_tid: p?.task.kernel_tid ?? tid,
        workspace_id,
        preset: input.preset,
        prompt: input.prompt,
        context: input.context ?? [],
        abilities: input.abilities ?? [],
        status: 'created',
        created_at: Date.now(),
        rounds: 0,
        tokens: 0,
        cost: 0,
    }
    const views = createViewStore(maxStoreBytes, archive?.views(task.kernel_tid, tid))
    if (priorViews.length) {
        views.seed(priorViews)
    }
    const state: State = {
        task: structuredClone(task),
        model,
        children: new Set(),
        inbox: [],
        history: createConversation(tid, prior, assignment, archive?.journal(task.kernel_tid, tid)),
        views,
        controller: new AbortController(),
        listeners: new Set(),
        results: [],
        todos: [],
    }

    state.saveInstructions = archive?.instructions(task.kernel_tid, tid)
    return state
}
