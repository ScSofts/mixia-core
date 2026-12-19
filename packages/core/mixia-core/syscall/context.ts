import type { Call } from '../runtime/dispatch.js'
import type { Settings } from '../runtime/options.js'
import { compactOptionsSchema } from '../schema/context.js'
import { recall, type Compact } from '../context/retrieval.js'

/** Add private recall and manual compaction ahead of the general syscall handler. */
export function createContextCalls(settings: Settings, compact: Compact, fallback: Call): Call {
    /** Scope each context operation to the caller and delegate other names unchanged. */
    return (s, name, args) => {
        if (name === 'context-compact') {
            return compact(s, compactOptionsSchema.parse(args))
        }
        if (name === 'context-list' || name === 'context-search' || name === 'context-read') {
            return recall(s, name, args, settings)
        }
        return fallback(s, name, args)
    }
}
