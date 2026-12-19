import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { checkRpc, rpcError } from 'mixia-rpc'

/** Validates a stable core version identifier (e.g. "local", "v0.1.0", "canary-2"). */
export const versionIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)

/** Validates one registered mixia-cli launch target in versions.json. */
export const coreVersionTargetSchema = z.strictObject({
    id: versionIdSchema,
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

/** Snapshot returned by daemon.versions.list. */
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
    /** Validate and atomically register a new target in versions.json. */
    register(input: RegisterVersionInput): Promise<CoreVersionTarget>
    /** Remove an inactive target from versions.json, rejecting active or running targets. */
    remove(id: string, runningId?: string): Promise<void>
    /** Atomically persist a new active version pointer after health verification. */
    setActive(id: string): Promise<CoreVersionTarget>
}

/** Atomically persist a UTF-8 JSON file using a sibling temporary file and rename. */
export async function writeJsonAtomic(filePath: string, payload: unknown, mode = 0o600): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`
    await writeFile(temp, JSON.stringify(payload, null, 2) + '\n', { mode })
    await rename(temp, filePath)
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
        data = {
            active: 'local',
            targets: {
                local: {
                    id: 'local',
                    command: process.execPath,
                    entry,
                    args: [],
                    label: 'default-local',
                    registered_at: Date.now(),
                },
            },
        }
        await writeJsonAtomic(filePath, data)
    }

    /** Retrieve a target by ID or raise NOT_FOUND. */
    function get(id: string): CoreVersionTarget {
        const target = data.targets[id]
        checkRpc(target !== undefined, 'Unknown core version: ' + id, 'NOT_FOUND')
        return target
    }

    /** Validate, store and persist a new core version target. */
    async function register(input: RegisterVersionInput): Promise<CoreVersionTarget> {
        const idParsed = versionIdSchema.safeParse(input.id)
        checkRpc(idParsed.success, 'Invalid version identifier', 'INVALID')
        const entry = await verifyEntryFile(resolve(input.entry))
        const target = coreVersionTargetSchema.parse({
            id: idParsed.data,
            command: input.command ?? process.execPath,
            entry,
            args: input.args ?? [],
            label: input.label,
            registered_at: Date.now(),
        })
        data = {
            ...data,
            targets: { ...data.targets, [target.id]: target },
        }
        await writeJsonAtomic(filePath, data)
        return target
    }

    /** Remove an inactive target while preventing removal of active or currently running targets. */
    async function remove(id: string, runningId?: string): Promise<void> {
        get(id)
        checkRpc(id !== data.active, 'Cannot remove the active core version', 'BUSY')
        checkRpc(id !== runningId, 'Cannot remove the currently running core version', 'BUSY')
        const nextTargets = { ...data.targets }
        delete nextTargets[id]
        data = { ...data, targets: nextTargets }
        await writeJsonAtomic(filePath, data)
    }

    /** Persist a verified target ID as the active core version. */
    async function setActive(id: string): Promise<CoreVersionTarget> {
        const target = get(id)
        data = { ...data, active: id }
        await writeJsonAtomic(filePath, data)
        return target
    }

    return {
        /** Return the active version ID and sorted registered core targets. */
        list: () => ({
            active: data.active,
            targets: Object.values(data.targets).sort((a, b) => a.id.localeCompare(b.id)),
        }),
        /** Return the currently active CoreVersionTarget. */
        active: () => get(data.active),
        get,
        register,
        remove,
        setActive,
    }
}
