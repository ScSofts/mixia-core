import { check } from '../common.js'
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

const viewNames = new Set(['view-list', 'view-read', 'view-search', 'view-match'])

/** Report whether a syscall name belongs to the builtin tool-result view family. */
export function isViewCall(name: string) {
    return viewNames.has(name)
}

/** Verify that a file-backed view still belongs to an authorized workspace scope for this task. */
function checkFileScope(s: State, entry: FileViewEntry, ownsFork: (tid: string, id: string) => boolean) {
    const { workspace_id, path } = entry.source
    if (entry.tool === 'fork-knowledge') {
        return !s.task.parent_tid && path === knowledge && ownsFork(s.task.tid, workspace_id)
    }
    if (entry.tool === 'knowledge-read') {
        return workspace_id === s.task.workspace_id && path === knowledge
    }
    if (workspace_id === 'global') {
        return entry.grants.includes('fs.read.global')
    }
    return workspace_id === s.task.workspace_id
}

/** Require an authorized view entry in the calling task and propagate its required grants. */
function requireEntry(s: State, callId: string, ownsFork: (tid: string, id: string) => boolean) {
    const entry = s.views.get(callId, s.task.abilities)
    check(entry, 'Tool result unavailable', 'NOT_FOUND')
    check(entry.kind !== 'file' || checkFileScope(s, entry, ownsFork), 'Tool result unavailable', 'NOT_FOUND')
    s.resultGrants = [...entry.grants]
    return entry
}

/** Handle builtin view-list, view-read, view-search and view-match syscalls ahead of fallback calls. */
export function createViewCalls(
    settings: Settings,
    storage: Storage,
    ownsFork: (tid: string, id: string) => boolean,
    fallback: Call,
): Call {
    const policy = resolveViewPolicy(settings.context)

    /** Route view syscalls to text or file-backed view handlers and delegate other names unchanged. */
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
            const entry = requireEntry(s, parsed.call_id, ownsFork)
            return entry.kind === 'file'
                ? readFileView(storage, entry, parsed, policy, s.controller.signal)
                : readView(entry, parsed, policy)
        }
        if (name === 'view-search') {
            const parsed = searchViewSchema.parse(args)
            const entry = requireEntry(s, parsed.call_id, ownsFork)
            return entry.kind === 'file'
                ? searchFileView(storage, entry, parsed, policy, s.controller.signal)
                : searchView(entry, parsed, policy)
        }
        const parsed = matchViewSchema.parse(args)
        const entry = requireEntry(s, parsed.call_id, ownsFork)
        return entry.kind === 'file'
            ? matchFileView(storage, entry, parsed, policy, s.controller.signal)
            : matchView(entry, parsed, policy)
    }
}
