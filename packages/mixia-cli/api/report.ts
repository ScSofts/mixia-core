import { check, usage } from 'mixia-core'
import type { Snapshot } from 'mixia-core'

/** Aggregate task usage and status for a kernel while leaving field projection to the API schema. */
export function report(tasks: Snapshot['tasks']) {
    const root = tasks[0]
    check(root && !root.parent_tid, 'Unknown kernel', 'NOT_FOUND')
    return {
        kernel_tid: root.tid,
        workspace_id: root.workspace_id,
        status: root.status,
        totals: {
            tasks: tasks.length,
            ...usage(tasks),
        },
        tasks,
    }
}
