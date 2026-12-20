import type { Storage } from '../workspace/store.js'
import { knowledge } from '../workspace/paths.js'
import { readPage } from '../workspace/content.js'
import { validate, textEditSchema, viewDefaults, type ViewPolicy } from '../schema.js'
import type { Call } from '../runtime/dispatch.js'

/** Bind knowledge operations to the caller's workspace without granting storage administration. */
export function createKnowledgeCalls(
    storage: Pick<Storage, 'read' | 'update'>,
    fallback: Call,
    viewPolicy: ViewPolicy = viewDefaults,
): Call {
    /** Resolve the workspace from task state after syscall authorization. */
    return (s, name, a) => {
        const { workspace_id: workspace, tid } = s.task
        if (name === 'knowledge-read') {
            return storage.read(workspace, knowledge, (file) =>
                readPage(file, a, viewPolicy, { workspace_id: workspace, path: knowledge }),
            )
        }
        if (name === 'knowledge-update') {
            const edit = validate(textEditSchema, a, name)
            return storage.update(workspace, edit.revision, edit.content, edit, tid, s.controller.signal)
        }
        return fallback(s, name, a)
    }
}
