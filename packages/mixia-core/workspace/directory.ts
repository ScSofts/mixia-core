import { z } from 'zod'
import * as fs from 'node:fs'
import { resolve } from 'node:path'
import { check } from '../common.js'
import { storageId, workspaceId, validate } from '../schema.js'
import { atomic } from './revisions.js'
import { inspect, knowledge, resolvePath, workspaceConfig } from './paths.js'
const lineageSchema = z.record(workspaceId, z.array(z.uuid()))

/** Initialize the shared directory and load the registered workspace lineage. */
export function createDirectory(directory: string) {
    const base = resolve(directory)
    fs.mkdirSync(base, { recursive: true })

    const internal = resolvePath(base, '.runtime')
    fs.mkdirSync(internal, { recursive: true, mode: 0o700 })
    const global = resolvePath(base, 'global')
    fs.mkdirSync(global, { recursive: true })

    /** Create a missing workspace document without overwriting an existing file. */
    function ensureFile(root: string, name: string, content: string) {
        const file = resolvePath(root, name)
        const existing = inspect(file)
        if (!existing) {
            fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 })
        } else {
            check(existing.isFile(), 'Expected a file at ' + name, 'PATH')
        }
    }
    ensureFile(global, knowledge, '# Shared resources\n')
    const lineage = resolvePath(internal, 'lineage.json')
    const ancestors = new Map(
        Object.entries(
            fs.existsSync(lineage)
                ? validate(lineageSchema, JSON.parse(fs.readFileSync(lineage, 'utf8')), 'workspace lineage')
                : {},
        ),
    )

    /** Atomically persist the current workspace ancestry map. */
    function save() {
        atomic(lineage, JSON.stringify(Object.fromEntries(ancestors)))
    }

    /** Resolve a valid storage ID even when the directory has yet to be created. */
    function location(id: string) {
        return resolvePath(base, validate(storageId, id, 'workspace id'))
    }

    /** Require a registered workspace or the reserved global directory. */
    function root(id: string) {
        check(id === 'global' || ancestors.has(id), 'Unknown workspace')
        return location(id)
    }

    /** Register a host-approved directory and supply any missing workspace documents. */
    function adopt(id: string) {
        const path = location(id)
        check(id !== 'global' && inspect(path)?.isDirectory(), 'Expected a regular workspace')
        ensureFile(path, knowledge, '# Workspace\n')
        ensureFile(path, workspaceConfig, '# Workspace settings\n')
        if (!ancestors.has(id)) {
            ancestors.set(id, [])
            save()
        }
        return id
    }

    /** Allocate a new regular workspace and register it for subsequent operations. */
    function create(id: string) {
        const path = location(id)
        check(id !== 'global' && !inspect(path), 'Workspace already exists')
        fs.mkdirSync(path)
        return adopt(id)
    }
    /** Resolve a workspace-relative path under a known root. */
    function file(id: string, path: string) {
        return resolvePath(root(id), path)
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
export type Directory = ReturnType<typeof createDirectory>
