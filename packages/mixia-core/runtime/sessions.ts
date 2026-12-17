import type { Registry } from '../task/registry.js'
import { terminal } from '../task/state.js'
import { check } from '../common.js'
import type { Publish } from '../event/stream.js'
import { savedTask, type createArchive } from './archive.js'

/** Connect lifecycle events to checkpoints and keep private histories host-side. */
export function createSessions(
    reg: Registry,
    archive: ReturnType<typeof createArchive> | undefined,
    emit: Publish,
) {
    /** Select checkpoint metadata for one kernel or the entire registry. */
    function tree(kernel?: string) {
        return reg.family(kernel).map(({ task }) => savedTask.parse(task))
    }

    /** Capture the kernel's conversation and current task tree. */
    function snapshot(id: string) {
        const s = reg.get(id)
        return { workspace: s.task.workspace_id, history: s.history.snapshot(), tasks: tree(id) }
    }

    /** Persist metadata and the compaction boundary without copying the full conversation. */
    function checkpoint(id: string) {
        const state = reg.get(id)
        archive?.checkpoint({
            workspace: state.task.workspace_id,
            tasks: tree(id),
            through: state.history.state.through,
        })
    }

    /** Require a finished kernel before returning its private snapshot. */
    function session(id: string) {
        const s = reg.get(id)
        check(!s.task.parent_tid && terminal(s), 'Expected finished kernel')
        return snapshot(id)
    }

    /** Forward operational events and signal save failures without raw error text. */
    const publish: Publish = (event) => {
        emit(event)
        if (!archive || !event.tid || !event.type.startsWith('task_')) {
            return
        }
        const id = reg.get(event.tid).task.kernel_tid
        try {
            checkpoint(id)
        } catch {
            emit({ type: 'checkpoint_failed', tid: id })
        }
    }
    return { tree, session, publish, checkpoint }
}
