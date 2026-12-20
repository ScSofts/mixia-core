import { check } from '../common.js'
import type { Args } from '../contracts.js'
import { matchFileView, readFileView, searchFileView } from '../context/view/file.js'
import { matchView, readView, searchView } from '../context/view/query.js'
import type { FileViewEntry } from '../context/view/store.js'
import type { Call } from '../runtime/dispatch.js'
import type { Settings } from '../runtime/options.js'
import {
    listViewSchema,
    matchViewSchema,
    readViewSchema,
    resolveViewPolicy,
    searchViewSchema,
} from '../schema/context.js'
import type { State } from '../task/state.js'
import { knowledge } from '../workspace/paths.js'
import type { Storage } from '../workspace/store.js'
import { isViewSyscall, type ViewSyscall } from './names.js'

/** Re-export the authoritative view syscall predicate for callers in runtime dispatch. */
export const isViewCall = isViewSyscall

/** Verify that a file-backed view still belongs to an authorized workspace scope for this task. */
function checkFileScope(s: State, entry: FileViewEntry) {
    const { workspace_id, path } = entry.source
    if (entry.tool === 'knowledge-read') {
        return workspace_id === s.task.workspace_id && path === knowledge
    }
    if (workspace_id === 'global') {
        return entry.grants.includes('fs.read.global')
    }
    return workspace_id === s.task.workspace_id
}

/** Require an authorized view entry in the calling task and propagate its required grants. */
function requireEntry(s: State, callId: string) {
    const entry = s.views.get(callId, s.task.abilities)
    check(entry, 'Tool result unavailable', 'NOT_FOUND')
    check(entry.kind !== 'file' || checkFileScope(s, entry), 'Tool result unavailable', 'NOT_FOUND')
    s.resultGrants = [...entry.grants]
    return entry
}

/** Handle builtin view-list, view-read, view-search and view-match syscalls ahead of fallback calls. */
export function createViewCalls(settings: Settings, storage: Pick<Storage, 'read'>, fallback: Call): Call {
    const policy = resolveViewPolicy(settings.context)
    const handlers: Record<ViewSyscall, (s: State, args: Args) => unknown> = {
        /** List accessible tool-result views currently stored for this task. */
        'view-list': (s, args) => {
            const parsed = listViewSchema.parse(args)
            return { views: s.views.list(s.task.abilities, parsed.limit) }
        },
        /** Read a bounded slice from a stored text or file-backed view by line or offset. */
        'view-read': (s, args) => {
            const parsed = readViewSchema.parse(args)
            const entry = requireEntry(s, parsed.call_id)
            return entry.kind === 'file'
                ? readFileView(storage, entry, parsed, policy, s.controller.signal)
                : readView(entry, parsed, policy)
        },
        /** Search a stored text or file-backed view for literal text matches. */
        'view-search': (s, args) => {
            const parsed = searchViewSchema.parse(args)
            const entry = requireEntry(s, parsed.call_id)
            return entry.kind === 'file'
                ? searchFileView(storage, entry, parsed, policy, s.controller.signal)
                : searchView(entry, parsed, policy)
        },
        /** Match lines of a stored text or file-backed view against a bounded regex. */
        'view-match': (s, args) => {
            const parsed = matchViewSchema.parse(args)
            const entry = requireEntry(s, parsed.call_id)
            return entry.kind === 'file'
                ? matchFileView(storage, entry, parsed, policy, s.controller.signal)
                : matchView(entry, parsed, policy)
        },
    }

    /** Route view syscalls to text or file-backed view handlers and delegate other names unchanged. */
    return (s, name, args) => (isViewSyscall(name) ? handlers[name](s, args) : fallback(s, name, args))
}
