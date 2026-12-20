import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { checkRpc, rpcError } from 'mixia-rpc'
import { createJsonStore, writeJsonAtomic } from '../storage/json.js'

/** Preserve the public atomic writer for callers that manage their own snapshots. */
export { writeJsonAtomic }

/** Validates a stable core version identifier (e.g. "local", "v0.1.0", "canary-2"). */
export const versionIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)

/** Identifies whether a version target runs core directly inside daemon or spawns an external process. */
export type CoreLaunchMode = 'direct' | 'external'

/** Validates one registered core launch target in versions.json. */
export const coreVersionTargetSchema = z.strictObject({
    id: versionIdSchema,
    mode: z.enum(['direct', 'external']).optional(),
    command: z.string().trim().min(1),
    entry: z.string().trim().min(1),
    args: z.array(z.string()).default([]),
    label: z.string().trim().min(1).optional(),
    registered_at: z.int().nonnegative(),
})

const registryFileSchema = z
    .strictObject({
        active: versionIdSchema,
        targets: z.record(versionIdSchema, coreVersionTargetSchema),
    })
    .refine((data) => Object.hasOwn(data.targets, data.active), {
        message: 'Active version must exist in targets',
    })

/** Describes one registered mixia-cli binary target managed by the daemon. */
export type CoreVersionTarget = z.infer<typeof coreVersionTargetSchema>

/** Input payload for registering a new mixia-core / mixia-cli version target. */
export interface RegisterVersionInput {
    id: string
    entry: string
    command?: string
    args?: string[]
    label?: string
}

/** Snapshot returned by daemon.version.list. */
export interface VersionRegistrySnapshot {
    active: string
    targets: CoreVersionTarget[]
}

/** Manages the persistent registry of mixia-core launch targets in versions.json. */
export interface VersionRegistry {
    /** Return the currently active version ID and all registered targets. */
    list(): VersionRegistrySnapshot
    /** Return the currently active CoreVersionTarget. */
    active(): CoreVersionTarget
    /** Look up one registered target by ID or throw NOT_FOUND. */
    get(id: string): CoreVersionTarget
    /** Validate and atomically register a target in versions.json, rejecting active/running overwrites. */
    register(input: RegisterVersionInput, runningId?: string): Promise<CoreVersionTarget>
    /** Remove an inactive target from versions.json, rejecting active or running targets. */
    remove(id: string, runningId?: string): Promise<void>
    /** Atomically persist a new active version pointer after health verification. */
    setActive(id: string): Promise<CoreVersionTarget>
}

/** Verify that a target entry script path is absolute and points to an existing regular file. */
async function verifyEntryFile(entryPath: string): Promise<string> {
    checkRpc(isAbsolute(entryPath), 'Version entry path must be absolute', 'PATH')
    const resolved = resolve(entryPath)
    let stat
    try {
        stat = await lstat(resolved)
    } catch {
        throw rpcError('NOT_FOUND', 'Version entry file does not exist: ' + resolved)
    }
    checkRpc(stat.isFile(), 'Version entry path must be a regular file: ' + resolved, 'PATH')
    return resolved
}

/** Seed both home initialization and missing registry recovery with the same validated local target. */
export function initialRegistry(entry: string, mode?: CoreLaunchMode) {
    const local = {
        id: 'local',
        ...(mode ? { mode } : {}),
        command: process.execPath,
        entry,
        label: 'default-local',
        registered_at: Date.now(),
    }
    return registryFileSchema.parse({ active: local.id, targets: { [local.id]: local } })
}

/** Load or seed the persistent mixia-core version registry from versions.json. */
export async function createVersionRegistry(
    filePath: string,
    fallbackEntry?: string,
): Promise<VersionRegistry> {
    let data: z.infer<typeof registryFileSchema>
    try {
        const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown
        const parsed = registryFileSchema.safeParse(raw)
        if (!parsed.success) {
            throw rpcError('CONFIG', 'Invalid versions.json: ' + parsed.error.issues[0]?.message)
        }
        data = parsed.data
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !fallbackEntry) {
            throw error
        }
        const entry = await verifyEntryFile(resolve(fallbackEntry))
        data = initialRegistry(entry)
        await writeJsonAtomic(filePath, data)
    }

    const store = createJsonStore(filePath, data)

    /** Return a detached target so callers cannot mutate a committed snapshot. */
    function get(id: string): CoreVersionTarget {
        const { targets } = store.read()
        checkRpc(Object.hasOwn(targets, id), 'Unknown core version: ' + id, 'NOT_FOUND')
        return structuredClone(targets[id]!)
    }

    /** Check the entry file before preparing a new registry snapshot. */
    async function validateTarget(input: RegisterVersionInput): Promise<CoreVersionTarget> {
        const idParsed = versionIdSchema.safeParse(input.id)
        checkRpc(idParsed.success, 'Invalid version identifier', 'INVALID')
        const entry = await verifyEntryFile(resolve(input.entry))
        return coreVersionTargetSchema.parse({
            id: idParsed.data,
            command: input.command ?? process.execPath,
            entry,
            args: input.args ?? [],
            ...(input.label === undefined ? {} : { label: input.label }),
            registered_at: Date.now(),
        })
    }

    /** Reserve the registration's position before checking the entry on disk. */
    function register(input: RegisterVersionInput, runningId?: string): Promise<CoreVersionTarget> {
        return store.update(async (current) => {
            checkRpc(input.id !== current.active, 'Cannot overwrite the active core version', 'BUSY')
            checkRpc(input.id !== runningId, 'Cannot overwrite the currently running core version', 'BUSY')
            const target = await validateTarget(input)
            const targets = { ...current.targets, [target.id]: target }
            return { state: { ...current, targets }, result: structuredClone(target) }
        })
    }

    /** Remove an inactive target while preventing removal of active or currently running targets. */
    function remove(id: string, runningId?: string): Promise<void> {
        return store.update((current) => {
            get(id)
            checkRpc(id !== current.active, 'Cannot remove the active core version', 'BUSY')
            checkRpc(id !== runningId, 'Cannot remove the currently running core version', 'BUSY')
            const targets = { ...current.targets }
            delete targets[id]
            return { state: { ...current, targets }, result: undefined }
        })
    }

    /** Persist a verified target ID as the active core version. */
    function setActive(id: string): Promise<CoreVersionTarget> {
        return store.update((current) => ({ state: { ...current, active: id }, result: get(id) }))
    }

    return {
        /** Return the active version ID and sorted registered core targets. */
        list: () => ({
            active: store.read().active,
            targets: Object.keys(store.read().targets)
                .sort((a, b) => a.localeCompare(b))
                .map(get),
        }),
        /** Return the currently active CoreVersionTarget. */
        active: () => get(store.read().active),
        get,
        register,
        remove,
        setActive,
    }
}
