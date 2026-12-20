import type { Args } from '../contracts.js'
import type { Call } from '../runtime/dispatch.js'
import type { Settings } from '../runtime/options.js'
import { compactOptionsSchema } from '../schema/context.js'
import { recall, type Compact } from '../context/retrieval.js'
import type { State } from '../task/state.js'
import { isContextSyscall, type ContextSyscall } from './names.js'

/** Add private recall and manual compaction ahead of the general syscall handler. */
export function createContextCalls(settings: Settings, compact: Compact, fallback: Call): Call {
    const handlers: Record<ContextSyscall, (s: State, args: Args) => unknown> = {
        /** Trigger manual conversation compaction with optional token target. */
        'context-compact': (s, args) => compact(s, compactOptionsSchema.parse(args)),
        /** List authorized historical message references for this task. */
        'context-list': (s, args) => recall(s, 'context-list', args, settings),
        /** Search authorized historical messages for literal text. */
        'context-search': (s, args) => recall(s, 'context-search', args, settings),
        /** Read one bounded page of an authorized historical message. */
        'context-read': (s, args) => recall(s, 'context-read', args, settings),
    }

    /** Scope each context operation to the caller and delegate other names unchanged. */
    return (s, name, args) => (isContextSyscall(name) ? handlers[name](s, args) : fallback(s, name, args))
}
