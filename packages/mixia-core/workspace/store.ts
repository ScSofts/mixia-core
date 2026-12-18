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

/** Compose registration, document editing, locks, fork management and file recovery. */
export function createStorage(
    directory: string,
    publish: Publish = () => undefined,
    viewPolicy: ViewPolicy = viewDefaults,
) {
    const registry = createDirectory(directory)
    const { root, file, create, adopt, list } = registry
    const locks = createLocks(publish)
    const files = createFiles(registry, locks)
    const forks = createForks(registry, locks, publish)
    // This synchronous critical section never spans an await or an inference.
    const writing = new Set<string>()

    /** Reject reentrant document and merge updates to the same workspace. */
    function exclusive<T>(id: string, run: () => T) {
        check(!writing.has(id), 'Workspace busy', 'LOCKED')
        writing.add(id)
        try {
            return run()
        } finally {
            writing.delete(id)
        }
    }

    /** Edit shared knowledge against an expected revision and return the new revision. */
    function update(
        id: string,
        expected: string,
        content: string,
        range?: { mode?: unknown; start?: unknown; end?: unknown },
        owner = 'user',
    ) {
        return exclusive(id, () => {
            check(id !== 'global', 'No global document')
            const path = file(id, knowledge)
            return locks.withWrites(
                owner,
                [{ workspace_id: id, path: knowledge }],
                () => edit(path, { ...range, revision: expected, content }, viewPolicy).revision,
            )
        })
    }

    return {
        root,
        file,
        create,
        adopt,
        list,
        locks,
        ...files,
        fork: forks.fork,
        /** Serialize destination changes while applying a reviewed workspace merge. */
        merge: (source: string, id: string, owner: string, review?: Parameters<typeof forks.merge>[3]) =>
            exclusive(id, () => forks.merge(source, id, owner, review)),
        /** Load shared knowledge and its revision for an optimistic update. */
        document: (id: string) => documentAt(file(id, knowledge)),
        update,
    }
}

/** Provides host storage operations. Callers must enforce task authority before using them. */
export type Storage = ReturnType<typeof createStorage>
