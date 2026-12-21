import type { Publish } from '../event/stream.js'
import { check } from '../common.js'
import { viewDefaults, type ViewPolicy } from '../schema.js'
import { createLocks } from '../lock/manager.js'
import { knowledge } from './paths.js'
import { documentAt } from './revisions.js'
import { edit } from './content.js'
import { createDirectory } from './directory.js'
import { createFiles } from './files.js'
import { createForks } from './forks.js'

/**
 * Initialize workspace storage and load the shared lineage before use.
 * Await every I/O operation, including checked paths. The in-memory workspace
 * list and lock inspection remain synchronous. Only one runtime may own a home.
 */
export async function createStorage(
    directory: string,
    publish: Publish = () => undefined,
    viewPolicy: ViewPolicy = viewDefaults,
    onBeforeReplace?: (workspaceId: string) => Promise<void>,
) {
    const registry = await createDirectory(directory)
    const { root, file, create, adopt, list } = registry
    const locks = createLocks(publish)
    const files = createFiles(registry, locks)
    const forks = createForks(registry, locks, publish, onBeforeReplace)
    // Workspace registration and fork ancestry share a single lineage file.
    let pending = Promise.resolve()

    /** Serialize registry changes without holding up operations in independent workspaces. */
    function register<T>(run: () => Promise<T>) {
        const result = pending.then(run)
        pending = result.then(
            () => undefined,
            () => undefined,
        )
        return result
    }

    /** Edit shared knowledge against an expected revision and return the new revision. */
    function update(
        id: string,
        expected: string,
        content: string,
        range?: { mode?: unknown; start?: unknown; end?: unknown },
        owner = 'user',
        signal?: AbortSignal,
    ) {
        return locks.withWrites(owner, [{ workspace_id: id, path: knowledge }], async () => {
            check(id !== 'global', 'No global document')
            const path = await file(id, knowledge)
            return (await edit(path, { ...range, revision: expected, content }, viewPolicy, signal)).revision
        })
    }

    return {
        root,
        file,
        /** Finish creating and recording a workspace before reporting its ID. */
        create: (id: string, signal?: AbortSignal) =>
            register(() => {
                signal?.throwIfAborted()
                return create(id)
            }),
        /** Persist registration of an existing workspace in lineage order. */
        adopt: (id: string) => register(() => adopt(id)),
        list,
        locks,
        ...files,
        /** Serialize updates to the lineage shared with workspace registration. */
        fork: (source: string, id: string, signal?: AbortSignal) =>
            register(() => forks.fork(source, id, signal)),
        merge: forks.merge,
        /** Load shared knowledge and its revision for an optimistic update. */
        document: (id: string) => files.read(id, knowledge, documentAt),
        update,
    }
}

/** Provides host storage operations. Callers must enforce task authority before using them. */
export type Storage = Awaited<ReturnType<typeof createStorage>>
