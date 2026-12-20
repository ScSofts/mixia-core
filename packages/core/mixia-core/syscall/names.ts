/** Context syscalls permitted inside a batch tool call and executable on live child state. */
export const BATCH_CONTEXT_SYSCALLS = ['context-compact', 'context-list', 'context-search'] as const

/** Complete set of private conversation context syscalls owned by an agent. */
export const CONTEXT_SYSCALLS = [...BATCH_CONTEXT_SYSCALLS, 'context-read'] as const

/** Complete set of builtin tool-result view syscalls routed to the runtime view store. */
export const VIEW_SYSCALLS = ['view-list', 'view-read', 'view-search', 'view-match'] as const

/** Union of context syscall names that can run inside a batch call. */
export type BatchContextSyscall = (typeof BATCH_CONTEXT_SYSCALLS)[number]

/** Union of all private conversation context syscall names. */
export type ContextSyscall = (typeof CONTEXT_SYSCALLS)[number]

/** Union of all builtin tool-result view syscall names. */
export type ViewSyscall = (typeof VIEW_SYSCALLS)[number]

const batchContextSet = new Set<string>(BATCH_CONTEXT_SYSCALLS)
const contextSet = new Set<string>(CONTEXT_SYSCALLS)
const viewSet = new Set<string>(VIEW_SYSCALLS)

/** Report whether a syscall name is a batch-eligible context operation. */
export function isBatchContextSyscall(name: string): name is BatchContextSyscall {
    return batchContextSet.has(name)
}

/** Report whether a syscall name belongs to the private conversation context family. */
export function isContextSyscall(name: string): name is ContextSyscall {
    return contextSet.has(name)
}

/** Report whether a syscall name belongs to the builtin tool-result view family. */
export function isViewSyscall(name: string): name is ViewSyscall {
    return viewSet.has(name)
}
