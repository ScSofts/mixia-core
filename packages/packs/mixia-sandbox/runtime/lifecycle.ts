import { runtimeError, type ContainerOwnerKey, type LogSink, type SlotReleaseReason } from 'mixia-core'
import type { SandboxConfig } from '../config/schema.js'
import { buildExecArgs, type ExecCommandPlan } from '../docker/args.js'
import type { DockerClient, DockerExecResult } from '../docker/client.js'
import type { MountController } from '../mount/controller.js'
import {
    fingerprintContainerBase,
    fingerprintWithScopes,
    formatOwnerKey,
    type ContainerSpec,
} from '../policy/fingerprint.js'
import {
    clearLiveContainerScopes,
    provisionManagedContainer,
    syncLiveContainerScopes,
    teardownManagedContainer,
} from './provision.js'
import type { QuarantineLedger } from './quarantine.js'
import {
    createOwnerSerializer,
    describeOwnerContainer,
    failWithQuarantine,
    hasStrayDescendants,
    listActiveContainers,
    logSandbox,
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
    readonly dataDir: string
    readonly docker: DockerClient
    readonly mount?: MountController | (() => Promise<MountController | undefined>)
    readonly quarantine: QuarantineLedger
    readonly homeHash: string
    readonly instanceId: string
    readonly onLog?: LogSink
}

/**
 * Manage one Docker container per occupied worker slot and one read-only container
 * per active kernel task, supporting live Linux rslave scope switches alongside
 * portable recreation, descendant cleanup, merge invalidation and quarantine.
 */
export function createContainerLifecycle(deps: LifecycleDeps) {
    const containers = new Map<string, ManagedContainer>()
    const epochs = new Map<string, number>()
    const serializeOwner = createOwnerSerializer()
    let mountPromise: Promise<MountController | undefined> | undefined

    /** Resolve and cache the active MountController (undefined when using portable recreation). */
    function resolveMount(): Promise<MountController | undefined> {
        if (!deps.mount) {
            return Promise.resolve(undefined)
        }
        if (typeof deps.mount !== 'function') {
            return Promise.resolve(deps.mount)
        }
        if (!mountPromise) {
            mountPromise = deps.mount()
        }
        return mountPromise
    }

    /** Return the current mount epoch for a workspace, bumped on every merge directory swap. */
    function workspaceEpoch(workspaceId: string): number {
        return epochs.get(workspaceId) ?? 0
    }

    /** Stop, force-remove and untrack one managed container, quarantining if removal fails. */
    async function destroyRecord(record: ManagedContainer, reason: string): Promise<void> {
        clearTimeout(record.idleTimer)
        record.idleTimer = undefined
        record.state = 'stopping'
        const mount = await resolveMount()
        const outcome = await teardownManagedContainer(deps, mount, record)
        if (containers.get(record.ownerKey) === record) {
            containers.delete(record.ownerKey)
        }
        if (!outcome.ok) {
            failWithQuarantine(deps.quarantine, deps.onLog, record, reason, outcome.reason)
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

    /** Attempt an in-place Linux rslave scope switch on a running compatible container. */
    async function tryLiveScopeSync(
        existing: ManagedContainer,
        mount: MountController,
        spec: ContainerSpec,
        fingerprint: string,
    ): Promise<boolean> {
        if (await syncLiveContainerScopes(deps, mount, existing, spec, fingerprint)) {
            return true
        }
        if (existing.stage) {
            await destroyRecord(existing, 'mount_sync_failed')
        }
        return false
    }

    /** Reuse a compatible running container, live-switch rslave scopes, or recreate cleanly. */
    async function ensureContainer(tid: string, spec: ContainerSpec): Promise<ManagedContainer> {
        const scopes = spec.scopes.map((item) => item.scope)
        if (deps.quarantine.isOwnerQuarantined(spec.ownerKey)) {
            throw runtimeError('LOCKED', 'Sandbox owner is quarantined pending reconciliation')
        }
        if (deps.quarantine.hasConflictingScope(spec.workspaceId, scopes)) {
            throw runtimeError('LOCKED', 'Requested write scope is quarantined pending reconciliation')
        }
        const baseFingerprint = fingerprintContainerBase(spec)
        const fingerprint = fingerprintWithScopes(baseFingerprint, scopes)
        const mount = await resolveMount()
        const existing = containers.get(spec.ownerKey)
        const running = existing ? await deps.docker.inspectRunning(existing.id) : false
        if (existing && running && existing.fingerprint === fingerprint) {
            clearTimeout(existing.idleTimer)
            existing.idleTimer = undefined
            return existing
        }
        const canLiveSync = Boolean(
            existing && running && mount && existing.baseFingerprint === baseFingerprint,
        )
        if (
            canLiveSync &&
            existing &&
            mount &&
            (await tryLiveScopeSync(existing, mount, spec, fingerprint))
        ) {
            return existing
        }
        if (existing && containers.get(spec.ownerKey) === existing) {
            await destroyRecord(existing, 'policy_or_assignment_changed')
        }
        const created = await provisionManagedContainer({
            deps,
            mount,
            tid,
            spec,
            fingerprint,
            baseFingerprint,
        })
        containers.set(spec.ownerKey, created)
        return created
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
                containerId: record.id,
                cwd: request.cwd,
                argv: request.plan.argv,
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

    /** Revoke writable mounts in place when idling in rslave mode, falling back to teardown on failure. */
    async function idleWritableRecord(record: ManagedContainer, mount: MountController): Promise<void> {
        if (await clearLiveContainerScopes(mount, record)) {
            armIdleTimer(record)
            return
        }
        await destroyRecord(record, 'slot_idle_umount_failed')
    }

    /** Destroy retired/cancelled slots immediately; revoke writable scopes before idling in rslave mode. */
    function onSlotRelease(slot: number, reason: SlotReleaseReason): Promise<void> {
        const ownerKey = formatOwnerKey({ kind: 'worker', slot })
        return serializeOwner(ownerKey, async () => {
            const existing = containers.get(ownerKey)
            if (!existing) {
                return
            }
            if (reason !== 'idle') {
                await destroyRecord(existing, `slot_${reason}`)
                return
            }
            if (existing.scopes.length === 0) {
                armIdleTimer(existing)
                return
            }
            const mount = await resolveMount()
            if (mount && existing.stage) {
                await idleWritableRecord(existing, mount)
                return
            }
            await destroyRecord(existing, 'slot_idle')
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
        /** Return non-sensitive snapshots for all live managed containers. */
        listActive: () => listActiveContainers(containers),
        closeAll,
    }
}

/** Exposes container lifecycle orchestration to the sandbox manager and tools. */
export type ContainerLifecycle = ReturnType<typeof createContainerLifecycle>
