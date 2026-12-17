import { check } from '../common.js'
import type { Call } from '../runtime/dispatch.js'
import type { Settings } from '../runtime/options.js'
import {
    listViewSchema,
    matchViewSchema,
    readViewSchema,
    resolveViewPolicy,
    searchViewSchema,
} from '../schema/context.js'
import { matchView, readView, searchView } from '../context/view/query.js'
import type { State } from '../task/state.js'

const viewNames = new Set(['view-list', 'view-read', 'view-search', 'view-match'])

/** Report whether a syscall name belongs to the builtin tool-result view family. */
export function isViewCall(name: string) {
    return viewNames.has(name)
}

/** Require an authorized view entry in the calling task and propagate its required grants. */
function requireEntry(s: State, callId: string) {
    const entry = s.views.get(callId, s.task.abilities)
    check(entry, 'Tool result unavailable', 'NOT_FOUND')
    s.resultGrants = [...entry.grants]
    return entry
}

/** Handle builtin view-list, view-read, view-search and view-match syscalls ahead of fallback calls. */
export function createViewCalls(settings: Settings, fallback: Call): Call {
    const policy = resolveViewPolicy(settings.context)

    /** Route view syscalls to the calling task's ViewStore and delegate all other names unchanged. */
    return (s, name, args) => {
        if (!isViewCall(name)) {
            return fallback(s, name, args)
        }
        if (name === 'view-list') {
            const parsed = listViewSchema.parse(args)
            return { views: s.views.list(s.task.abilities, parsed.limit) }
        }
        if (name === 'view-read') {
            const parsed = readViewSchema.parse(args)
            return readView(requireEntry(s, parsed.call_id), parsed, policy)
        }
        if (name === 'view-search') {
            const parsed = searchViewSchema.parse(args)
            return searchView(requireEntry(s, parsed.call_id), parsed, policy)
        }
        const parsed = matchViewSchema.parse(args)
        return matchView(requireEntry(s, parsed.call_id), parsed, policy)
    }
}
