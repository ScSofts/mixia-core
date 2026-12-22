import { z } from 'zod'
import {
    check,
    compactOptionsSchema,
    compactResultSchema,
    identifier,
    modelProfileSchema,
    modelSwitchOptionsSchema,
    modelSwitchResultSchema,
    nonempty,
    offsetSchema,
    reasoningEffortSchema,
    stringsSchema,
    taskStatusSchema,
    taskMetadataSchema,
    workspaceId,
    type Runtime,
} from 'mixia-core'
import { empty, ack, task, kernel, workspace, method } from './method.js'
import { report } from './report.js'

const defaults = [
    ...['read', 'write', 'create', 'copy', 'move', 'list', 'stat', 'recycle', 'lock'].map(
        (op) => 'fs.' + op + '.workspace',
    ),
    'fs.read.global',
    'fs.list.global',
    'fs.stat.global',
]

const startParams = workspace.partial().extend({
    prompt: nonempty,
    abilities: stringsSchema.optional(),
    model: nonempty.optional(),
    reasoning_effort: reasoningEffortSchema.optional(),
})
const startResult = workspace.extend(task.shape)
const modelListResult = z.strictObject({ default_model: nonempty, models: modelProfileSchema.array() })
const taskResult = taskMetadataSchema.pick({ tid: true, status: true, deliverable: true, error_code: true })
const reportResult = kernel.extend({
    workspace_id: workspaceId,
    status: taskStatusSchema,
    totals: z.strictObject({ tasks: offsetSchema, tokens: offsetSchema, cost: z.number().nonnegative() }),
    tasks: taskMetadataSchema.array(),
})
const worker = z.strictObject({
    id: identifier,
    name: identifier,
    description: nonempty,
    model: nonempty,
    skills: stringsSchema,
    supported_abilities: stringsSchema,
})

/** Wait until all promises in the array settle or the given deadline expires. */
async function waitWithDeadline(waits: Promise<unknown>[], timeoutMs: number): Promise<boolean> {
    if (!waits.length) {
        return true
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = Promise.allSettled(waits).then(() => true)
    const expired = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
        timer.unref()
    })
    try {
        return await Promise.race([settled, expired])
    } finally {
        if (timer) {
            clearTimeout(timer)
        }
    }
}

/** Register task and session operations while tracking kernels started by this client. */
export function taskMethods(runtime: Runtime, initial: string) {
    const { archive } = runtime
    const active = new Map<string, Promise<unknown>>()
    let closing = false
    let draining = false

    /** Create a fresh task tree using explicit inputs or a saved kernel conversation. */
    async function start(params: z.infer<typeof startParams>, resume?: string) {
        check(!closing && !draining, 'Server is draining', 'BUSY')
        const saved = resume ? archive?.recover(resume) : undefined
        const workspace = saved?.workspace ?? params.workspace_id ?? initial
        const tid = await runtime.start(
            workspace,
            params.prompt,
            params.abilities ?? defaults,
            saved?.history,
            saved?.through,
            saved?.views,
            params.model !== undefined || params.reasoning_effort !== undefined
                ? {
                      ...(params.model !== undefined ? { model: params.model } : {}),
                      ...(params.reasoning_effort !== undefined
                          ? { reasoning_effort: params.reasoning_effort }
                          : {}),
                  }
                : undefined,
        )
        if (closing || draining) {
            await runtime.cancel(tid)
            throw new Error('Client closed')
        }
        const completion = runtime.wait(tid).finally(() => active.delete(tid))
        active.set(tid, completion)
        return { tid, workspace_id: workspace }
    }

    /** Reject new kernel starts, wait up to timeoutMs for active kernels, and cancel leftovers. */
    async function drain(timeoutMs: number) {
        draining = true
        const finished = await waitWithDeadline([...active.values()], timeoutMs)
        if (finished && active.size === 0) {
            return { drained: true, cancelled_kernels: 0 }
        }
        const remaining = [...active.keys()]
        await Promise.all(remaining.map((tid) => runtime.cancel(tid)))
        return { drained: remaining.length === 0, cancelled_kernels: remaining.length }
    }

    const methods = {
        'context.compact': method(task.extend(compactOptionsSchema.shape), compactResultSchema, (p) =>
            runtime.compact(p.tid, { target_tokens: p.target_tokens }),
        ),
        'model.list': method(empty, modelListResult, runtime.listModels),
        'model.switch': method(modelSwitchOptionsSchema, modelSwitchResultSchema, (p) =>
            runtime.switchModel(p),
        ),
        'history.delete': method(kernel, ack, (p) => runtime.removeHistory(p.kernel_tid)),
        'worker.preset.list': method(empty, worker.array(), runtime.listWorkers),
        'kernel.start': method(startParams, startResult, start),
        'session.list': method(
            empty,
            taskMetadataSchema
                .pick({
                    tid: true,
                    workspace_id: true,
                    created_at: true,
                    status: true,
                })
                .array(),
            () => archive?.sessions() ?? [],
        ),
        'session.resume': method(
            startParams.omit({ workspace_id: true }).extend(task.shape),
            startResult,
            (p) => {
                check(archive, 'Persistence disabled')
                check(!active.has(p.tid), 'Kernel still active', 'BUSY')
                return start(p, p.tid)
            },
        ),
        'task.list': method(kernel.partial(), taskMetadataSchema.array(), (p) => runtime.tree(p.kernel_tid)),
        'task.report': method(kernel, reportResult, (p) => {
            const live = runtime.tree(p.kernel_tid)
            return report(live.length ? live : (archive?.metadata(p.kernel_tid).tasks ?? []))
        }),
        'task.wait': method(task, taskResult, (p) => runtime.wait(p.tid)),
        'task.cancel': method(task, ack, (p) => runtime.cancel(p.tid)),
    }
    return {
        methods,
        drain,
        /** Cancel outstanding client kernels and wait for their cleanup. */
        close: () => {
            closing = true
            return Promise.all([...active.keys()].map((tid) => runtime.cancel(tid)))
        },
    }
}
