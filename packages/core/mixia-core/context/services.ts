import { check } from '../common.js'
import type { Services } from '../ability/execute.js'
import type { ContextOptions } from '../schema/context.js'
import { readerFor, type Compact } from './retrieval.js'

/** Bind history and compaction functions to the lifetime of a tool operation. */
export function services(
    options: ContextOptions | undefined,
    manual: Compact,
    remove: (id: string) => void,
): Services {
    /** Supply cleanup access only when the operation declares the deletion grant. */
    return (s, signal, grants) => {
        const operation = s.operation

        /** Reject callbacks after cancellation or completion. */
        function guard() {
            signal.throwIfAborted()
            check(s.operation === operation, 'Tool operation closed', 'DENIED')
        }
        const history = readerFor(s, options, guard)

        /** Recheck deletion authority immediately before removing a session. */
        const cleanup = (id: string) => {
            guard()
            check(s.task.abilities.includes('history.delete'), 'Missing permission', 'DENIED')
            remove(id)
        }
        return {
            history: grants.includes('history.delete') ? { ...history, remove: cleanup } : history,
            context: {
                /** Rebuild the calling task's context while the operation is active. */
                compact: (input) => {
                    guard()
                    return manual(s, input)
                },
            },
        }
    }
}
