import type { Storage } from '../workspace/store.js'
import { check, string } from '../common.js'
import { knowledge } from '../workspace/paths.js'
import { readChunk, readText } from '../workspace/content.js'
import { kernelTools, protocol } from '../model/protocol.js'
import { validate, textEditSchema, viewDefaults, type ViewPolicy } from '../schema.js'
import type { Call } from '../runtime/dispatch.js'

/** Route workspace operations while tracking forks by owning kernel ID. */
export function createWorkspaceCalls(
    storage: Storage,
    fallback: Call,
    viewPolicy: ViewPolicy = viewDefaults,
) {
    const forks = new Map<string, Set<string>>()

    /** Read either a chunk at an explicit byte offset or the full UTF-8 document for view limiting. */
    function readDocument(file: string, at: unknown) {
        if (at !== undefined) {
            return readChunk(file, at, viewPolicy)
        }
        return readText(file, viewPolicy.max_file_bytes)
    }

    /** Remember a fork so only its creating kernel can review or merge it. */
    function track(kernel: string, id: string) {
        if (!forks.has(kernel)) {
            forks.set(kernel, new Set())
        }
        forks.get(kernel)!.add(id)
        return id
    }

    /** Copy the selected workspace and record the new owner. */
    const fork = async (tid: string, workspace: string, id: string, signal: AbortSignal) =>
        track(tid, await storage.fork(workspace, id, signal))

    /** Verify that a kernel owns the referenced fork and return its validated ID. */
    function ownedFork(tid: string, value: unknown) {
        const id = string(value)
        check(forks.get(tid)?.has(id), 'Expected a fork owned by this kernel')
        return id
    }

    /** Handle knowledge reads, enforce kernel-only operations and forward other calls. */
    const call: Call = (s, name, a) => {
        const signal = s.controller.signal
        const { workspace_id: workspace, tid, parent_tid } = s.task
        if (name === 'knowledge-read') {
            return storage.read(workspace, knowledge, (file) => readDocument(file, a.offset))
        }
        if (protocol.some((t) => t.name === name) && !name.startsWith('ability-')) {
            throw new Error('Use structured response for ' + name)
        }

        if (!kernelTools.some((t) => t.name === name)) {
            return fallback(s, name, a)
        }
        check(!parent_tid, 'Kernel only', 'DENIED')
        switch (name) {
            case 'todos':
                return structuredClone(s.todos)
            case 'knowledge-update': {
                const edit = validate(textEditSchema, a, name)
                return storage.update(workspace, edit.revision, edit.content, edit, tid, signal)
            }
            case 'workspace-create':
                return storage.create(string(a.id), signal)
            case 'workspace-list':
                return storage.list()
            case 'workspace-fork':
                return fork(tid, workspace, string(a.id), signal)
            case 'fork-knowledge':
                return storage.read(ownedFork(tid, a.id), knowledge, (file) => readDocument(file, a.offset))
            case 'workspace-merge':
                return storage.merge(
                    ownedFork(tid, a.id),
                    workspace,
                    tid,
                    a.source
                        ? {
                              source: string(a.source),
                              destination: string(a.destination),
                          }
                        : undefined,
                    signal,
                )
        }

        throw new Error('Unknown kernel tool ' + name)
    }
    return { call, fork }
}
