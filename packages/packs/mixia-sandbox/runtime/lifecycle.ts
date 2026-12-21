import {
    runtimeError,
    type ContainerOwnerKey,
    type LogSink,
    type SandboxContainerInfo,
    type SlotReleaseReason,
} from 'mixia-core'
import type { SandboxConfig } from '../config/schema.js'
import { buildCreateArgs, buildExecArgs, type ExecCommandPlan } from '../docker/args.js'
import type { DockerClient, DockerExecResult } from '../docker/client.js'
import { fingerprintContainer, formatOwnerKey, type ContainerSpec } from '../policy/fingerprint.js'
import type { QuarantineLedger } from './quarantine.js'
import {
    createOwnerSerializer,
    describeOwnerContainer,
    hasStrayDescendants,
    logSandbox,
    terminateContainer,
    type ManagedContainer,
} from './teardown.js'

/** Request payload for running one command inside a prepared owner container. */
export interface LifecycleExecRequest {
    readonly tid: string
    readonly spec: ContainerSpec
    readonly cwd: string
    readonly plan: ExecCommandPlan
    readonly timeoutMs: number
    readonly maxOutputBytes: number
    readonly signal: AbortSignal
}

/** Dependencies required to coordinate slot- and kernel-bound container lifecycles. */
export interface LifecycleDeps {
    readonly config: SandboxConfig
    readonly docker: DockerClient
    readonly quarantine: QuarantineLedger
    readonly homeHash: string
    readonly instanceId: string
    readonly onLog?: LogSink
}

/**
 * Manage one Docker container per occupied worker slot and one read-only container
 * per active kernel task, enforcing fingerprint compatibility, descendant cleanup,
 * workspace merge invalidation and quarantine on failed teardown.
 */
export function createContainerLifecycle(deps: LifecycleDeps) {
    const containers = new Map<string, ManagedContainer>()
    const epochs = new Map<string, number>()
    const serializeOwner = createOwnerSerializer()

    /** Return the current mount epoch for a workspace, bumped on every merge directory swap. */
    function workspaceEpoch(workspaceId: string): number {
        return epochs.get(workspaceId) ?? 0
    }

    /** Stop, force-remove and untrack one managed container, quarantining if removal fails. */
    async function destroyRecord(record: ManagedContainer, reason: string): Promise<void> {
        clearTimeout(record.idleTimer)
        record.idleTimer = undefined
        record.state = 'stopping'
        const outcome = await terminateContainer(deps.docker, record.id, deps.config.cleanup_timeout_ms)
        if (containers.get(record.ownerKey) === record) {
            containers.delete(record.ownerKey)
        }
        if (!outcome.ok) {
            deps.quarantine.add({
                ownerKey: record.ownerKey,
                containerId: record.id,
                workspaceId: record.workspaceId,
                scopes: record.scopes,
                reason: `${reason}: ${outcome.reason}`,
            })
            logSandbox(deps.onLog, 'error', 'Container cleanup failed; slot quarantined', {
                owner: record.ownerKey,
                container_id: record.id,
                workspace_id: record.workspaceId,
                reason: outcome.reason,
            })
            throw runtimeError('LOCKED', 'Sandbox cleanup uncertain; slot quarantined pending reconciliation')
        }
        logSandbox(deps.onLog, 'debug', 'Destroyed sandbox container', {
            owner: record.ownerKey,
            container_id: record.id,
            reason,
        })
    }

    /** Destroy the active container for one owner key if one currently exists. */
    function destroyOwner(ownerKey: string, reason: string): Promise<void> {
        return serializeOwner(ownerKey, async () => {
            const existing = containers.get(ownerKey)
            if (!existing) {
                return
            }
            await destroyRecord(existing, reason)
        })
    }

    /** Create and start a fresh hardened container for the given specification. */
    async function createFresh(
        tid: string,
        spec: ContainerSpec,
        fingerprint: string,
    ): Promise<ManagedContainer> {
        const args = buildCreateArgs(spec, deps.homeHash, deps.instanceId)
        const id = await deps.docker.create(args, undefined)
        try {
            await deps.docker.start(id, undefined)
        } catch (error) {
            await terminateContainer(deps.docker, id, deps.config.cleanup_timeout_ms)
            throw error
        }
        const record: ManagedContainer = {
            id,
            ownerKey: spec.ownerKey,
            tid,
            workspaceId: spec.workspaceId,
            toolchain: spec.toolchain,
            fingerprint,
            scopes: spec.scopes.map((item) => item.scope),
            state: 'running',
        }
        containers.set(spec.ownerKey, record)
        logSandbox(deps.onLog, 'info', 'Started sandbox container', {
            owner: spec.ownerKey,
            container_id: id,
            workspace_id: spec.workspaceId,
            toolchain: spec.toolchain,
            read_only: record.scopes.length === 0,
        })
        return record
    }

    /** Reuse a compatible running container or recreate it when the fingerprint differs. */
    async function ensureContainer(tid: string, spec: ContainerSpec): Promise<ManagedContainer> {
        const scopes = spec.scopes.map((item) => item.scope)
        if (deps.quarantine.isOwnerQuarantined(spec.ownerKey)) {
            throw runtimeError('LOCKED', 'Sandbox owner is quarantined pending reconciliation')
        }
        if (deps.quarantine.hasConflictingScope(spec.workspaceId, scopes)) {
            throw runtimeError('LOCKED', 'Requested write scope is quarantined pending reconciliation')
        }
        const fingerprint = fingerprintContainer(spec)
        const existing = containers.get(spec.ownerKey)
        if (
            existing &&
            existing.fingerprint === fingerprint &&
            (await deps.docker.inspectRunning(existing.id))
        ) {
            clearTimeout(existing.idleTimer)
            existing.idleTimer = undefined
            return existing
        }
        if (existing) {
            await destroyRecord(existing, 'policy_or_assignment_changed')
        }
        return createFresh(tid, spec, fingerprint)
    }

    /** Clean up after one exec call, escalating to container destruction on abort, timeout or stray PIDs. */
    async function settleAfterExec(record: ManagedContainer, result: DockerExecResult): Promise<void> {
        if (result.aborted || result.timedOut) {
            await destroyRecord(record, result.aborted ? 'execution_aborted' : 'execution_timed_out')
            return
        }
        if (await hasStrayDescendants(deps.docker, record.id, deps.config.cleanup_timeout_ms)) {
            await destroyRecord(record, 'stray_descendants')
        }
    }

    /** Prepare the owner's container, run one command and guarantee descendant cleanup before returning. */
    function execute(request: LifecycleExecRequest): Promise<DockerExecResult> {
        return serializeOwner(request.spec.ownerKey, async () => {
            request.signal.throwIfAborted()
            const record = await ensureContainer(request.tid, request.spec)
            const args = buildExecArgs(record.id, request.cwd, request.plan)
            const result = await deps.docker.exec({
                args,
                stdin: request.plan.stdin,
                timeoutMs: request.timeoutMs,
                maxOutputBytes: request.maxOutputBytes,
                signal: request.signal,
            })
            await settleAfterExec(record, result)
            return result
        })
    }

    /** Schedule idle container expiry for a read-only slot container returned to idle. */
    function armIdleTimer(record: ManagedContainer) {
        clearTimeout(record.idleTimer)
        record.idleTimer = setTimeout(() => {
            void destroyOwner(record.ownerKey, 'idle_timeout').catch(() => undefined)
        }, deps.config.container_idle_ms)
        record.idleTimer.unref()
    }

    /** Destroy writable or retired slot containers immediately and arm idle TTL for read-only idle slots. */
    function onSlotRelease(slot: number, reason: SlotReleaseReason): Promise<void> {
        const ownerKey = formatOwnerKey({ kind: 'worker', slot })
        return serializeOwner(ownerKey, async () => {
            const existing = containers.get(ownerKey)
            if (!existing) {
                return
            }
            if (reason !== 'idle' || existing.scopes.length > 0) {
                await destroyRecord(existing, `slot_${reason}`)
                return
            }
            armIdleTimer(existing)
        })
    }

    /** Tear down a stopping task's container before core releases task locks. */
    function onTaskStop(tid: string, owner?: ContainerOwnerKey): Promise<void> {
        if (!owner) {
            return Promise.resolve()
        }
        const ownerKey = formatOwnerKey(owner)
        return serializeOwner(ownerKey, async () => {
            const existing = containers.get(ownerKey)
            if (!existing || (owner.kind === 'worker' && existing.tid !== tid)) {
                return
            }
            await destroyRecord(existing, 'task_stopped')
        })
    }

    /** Bump workspace epoch and destroy all warm containers mounted to the workspace before merge swap. */
    async function onWorkspaceReplace(workspaceId: string): Promise<void> {
        epochs.set(workspaceId, workspaceEpoch(workspaceId) + 1)
        const affected = [...containers.values()].filter((item) => item.workspaceId === workspaceId)
        await Promise.all(affected.map((item) => destroyOwner(item.ownerKey, 'workspace_replaced')))
    }

    /** Return non-sensitive snapshots for all live managed containers. */
    function listActive(): SandboxContainerInfo[] {
        return [...containers.values()].map((live) => ({
            id: live.id,
            toolchain: live.toolchain,
            state: live.state,
            read_only: live.scopes.length === 0,
            quarantined: false,
        }))
    }

    /** Force-remove all containers owned by this runtime instance on shutdown. */
    async function closeAll(): Promise<void> {
        const keys = [...containers.keys()]
        await Promise.allSettled(keys.map((ownerKey) => destroyOwner(ownerKey, 'runtime_shutdown')))
    }

    return {
        workspaceEpoch,
        execute,
        onSlotRelease,
        onTaskStop,
        onWorkspaceReplace,
        /** Return non-sensitive container metadata for one worker slot or kernel task. */
        describeOwner: (owner: ContainerOwnerKey) =>
            describeOwnerContainer(owner, containers, deps.quarantine),
        listActive,
        closeAll,
    }
}

/** Exposes container lifecycle orchestration to the sandbox manager and tools. */
export type ContainerLifecycle = ReturnType<typeof createContainerLifecycle>
