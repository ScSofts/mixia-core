import { z } from 'zod'
import * as fs from 'node:fs/promises'
import { resolve } from 'node:path'
import { check } from '../common.js'
import { storageId, workspaceId, validate } from '../schema.js'
import { atomic } from './revisions.js'
import { inspect, knowledge, resolvePath, workspaceConfig } from './paths.js'
const lineageSchema = z.record(workspaceId, z.array(z.uuid()))

/** Initialize the shared directory and load the registered workspace lineage. */
export async function createDirectory(directory: string) {
    const base = resolve(directory)
    await fs.mkdir(base, { recursive: true })

    const internal = await resolvePath(base, '.runtime')
    await fs.mkdir(internal, { recursive: true, mode: 0o700 })
    const global = await resolvePath(base, 'global')
    await fs.mkdir(global, { recursive: true })
    if (process.platform !== 'win32') {
        // Keep the global workspace root traversable for read-only unprivileged sandbox mounts.
        await fs.chmod(global, 0o755)
    }

    /** Create a missing workspace document without overwriting an existing file. */
    async function ensureFile(root: string, name: string, content: string) {
        const file = await resolvePath(root, name)
        const existing = await inspect(file)
        if (!existing) {
            await fs.writeFile(file, content, { flag: 'wx', mode: 0o600 })
        } else {
            check(existing.isFile(), 'Expected a file at ' + name, 'PATH')
        }
    }
    await ensureFile(global, knowledge, '# Shared resources\n')
    const lineage = await resolvePath(internal, 'lineage.json')
    const ancestors = new Map(
        Object.entries(
            (await inspect(lineage))
                ? validate(lineageSchema, JSON.parse(await fs.readFile(lineage, 'utf8')), 'workspace lineage')
                : {},
        ),
    )

    /** Atomically persist the current workspace ancestry map. */
    function save() {
        return atomic(lineage, JSON.stringify(Object.fromEntries(ancestors)))
    }

    /** Resolve a valid storage ID even when the directory has yet to be created. */
    function location(id: string) {
        return resolvePath(base, validate(storageId, id, 'workspace id'))
    }

    /** Require a registered workspace or the reserved global directory. */
    async function root(id: string) {
        check(id === 'global' || ancestors.has(id), 'Unknown workspace')
        return location(id)
    }

    /** Register a host-approved directory and supply any missing workspace documents. */
    async function adopt(id: string) {
        const path = await location(id)
        check(id !== 'global' && (await inspect(path))?.isDirectory(), 'Expected a regular workspace')
        await ensureFile(path, knowledge, '# Workspace\n')
        await ensureFile(path, workspaceConfig, '# Workspace settings\n')
        if (!ancestors.has(id)) {
            ancestors.set(id, [])
            await save()
        }
        return id
    }

    /** Allocate a new regular workspace and register it for subsequent operations. */
    async function create(id: string) {
        const path = await location(id)
        check(id !== 'global' && !(await inspect(path)), 'Workspace already exists')
        await fs.mkdir(path)
        return adopt(id)
    }
    /** Resolve a workspace-relative path under a known root. */
    async function file(id: string, path: string) {
        return resolvePath(await root(id), path)
    }

    return {
        internal,
        location,
        ancestors,
        save,
        root,
        file,
        adopt,
        create,
        /** Return only registered regular workspace IDs. */
        list: () => [...ancestors.keys()],
    }
}

/** Holds the internal root, ancestry map and functions for managing workspace registration. */
export type Directory = Awaited<ReturnType<typeof createDirectory>>
