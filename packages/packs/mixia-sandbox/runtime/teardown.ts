import { runtimeError, type ContainerOwnerKey, type LogSink, type SandboxContainerInfo } from 'mixia-core'
import type { ToolchainName } from '../config/schema.js'
import type { DockerClient } from '../docker/client.js'
import type { PreparedStage } from '../mount/controller.js'
import { formatOwnerKey } from '../policy/fingerprint.js'
import type { ResolvedScope } from '../policy/scopes.js'
import type { QuarantineLedger } from './quarantine.js'

/** Internal live state for one managed container bound to a worker slot or kernel task. */
export interface ManagedContainer {
    id: string
    ownerKey: string
    tid: string
    workspaceId: string
    toolchain: ToolchainName
    fingerprint: string
    baseFingerprint: string
    scopes: readonly string[]
    resolvedScopes: readonly ResolvedScope[]
    stage?: PreparedStage
    state: 'running' | 'stopping'
    idleTimer?: ReturnType<typeof setTimeout>
}

/** Baseline process count inside a healthy idle `--init` + `sleep infinity` container. */
export const IDLE_PROCESS_CEILING = 2

/** Detect Docker errors indicating a container was already removed externally. */
export function isNotFoundError(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error)
    return /no such container|not found/i.test(text)
}

/** Emit a structured redacted operational log record for sandbox lifecycle transitions. */
export function logSandbox(
    onLog: LogSink | undefined,
    level: 'debug' | 'info' | 'warn' | 'error',
    message: string,
    data?: Record<string, unknown>,
) {
    onLog?.({
        time: Date.now(),
        level,
        category: 'daemon',
        source: 'sandbox',
        message,
        ...(data ? { data } : {}),
    })
}

/** Kill all descendants and force-remove a container, reporting whether removal is confirmed. */
export async function terminateContainer(
    docker: DockerClient,
    containerId: string,
    timeoutMs: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
        await docker.kill(containerId, 'SIGKILL', timeoutMs)
    } catch {
        // Continue into forced removal; rm -f also handles already-stopped containers.
    }
    try {
        await docker.remove(containerId, true, timeoutMs)
        return { ok: true }
    } catch (error) {
        if (isNotFoundError(error)) {
            return { ok: true }
        }
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
}

/** Check whether any stray background descendants survived after a completed command. */
export async function hasStrayDescendants(
    docker: DockerClient,
    containerId: string,
    timeoutMs: number,
): Promise<boolean> {
    try {
        return (await docker.countProcesses(containerId, timeoutMs)) > IDLE_PROCESS_CEILING
    } catch {
        return true
    }
}

/** Serialize async operations per owner key to prevent concurrent create/remove races. */
export function createOwnerSerializer() {
    const chains = new Map<string, Promise<void>>()

    /** Enqueue one async callback behind any active operation for the same owner key. */
    return function serializeOwner<T>(ownerKey: string, run: () => Promise<T>): Promise<T> {
        const previous = chains.get(ownerKey) ?? Promise.resolve()
        const next = previous.then(run, run)
        const tail = next.then(
            () => undefined,
            () => undefined,
        )
        chains.set(ownerKey, tail)
        void tail.finally(() => {
            if (chains.get(ownerKey) === tail) {
                chains.delete(ownerKey)
            }
        })
        return next
    }
}

/** Project one owner's quarantined or active container state into public process metadata. */
export function describeOwnerContainer(
    owner: ContainerOwnerKey,
    containers: ReadonlyMap<string, ManagedContainer>,
    quarantine: QuarantineLedger,
): SandboxContainerInfo | null {
    const ownerKey = formatOwnerKey(owner)
    const quarantined = quarantine.list().find((entry) => entry.owner_key === ownerKey)
    if (quarantined) {
        return {
            id: quarantined.container_id,
            toolchain: 'unknown',
            state: 'quarantined',
            read_only: quarantined.scopes.length === 0,
            quarantined: true,
        }
    }
    const live = containers.get(ownerKey)
    if (!live) {
        return null
    }
    return {
        id: live.id,
        toolchain: live.toolchain,
        state: live.state,
        read_only: live.scopes.length === 0,
        quarantined: false,
    }
}

/** Project all active managed containers into non-sensitive public status entries. */
export function listActiveContainers(
    containers: ReadonlyMap<string, ManagedContainer>,
): SandboxContainerInfo[] {
    return [...containers.values()].map((live) => ({
        id: live.id,
        toolchain: live.toolchain,
        state: live.state,
        read_only: live.scopes.length === 0,
        quarantined: false,
    }))
}

/** Record an uncertain teardown failure in the quarantine ledger and raise a LOCKED error. */
export function failWithQuarantine(
    quarantine: QuarantineLedger,
    onLog: LogSink | undefined,
    record: ManagedContainer,
    reason: string,
    detail: string,
): never {
    quarantine.add({
        ownerKey: record.ownerKey,
        containerId: record.id,
        workspaceId: record.workspaceId,
        scopes: record.scopes,
        reason: `${reason}: ${detail}`,
    })
    logSandbox(onLog, 'error', 'Container cleanup failed; slot quarantined', {
        owner: record.ownerKey,
        container_id: record.id,
        workspace_id: record.workspaceId,
        reason: detail,
    })
    throw runtimeError('LOCKED', 'Sandbox cleanup uncertain; slot quarantined pending reconciliation')
}
