import { resolve } from 'node:path'
import {
    check,
    uuid,
    type AgentRole,
    type ContainerOwnerKey,
    type ExecutionLifecycleHooks,
    type LogSink,
    type SandboxContainerInfo,
    type Storage,
} from 'mixia-core'
import type { SandboxConfig, ToolchainName } from '../config/schema.js'
import { buildExecCommand, LABEL_HOME_HASH, LABEL_MANAGED } from '../docker/args.js'
import { createDockerCliClient, type DockerClient } from '../docker/client.js'
import { buildContainerSpec, hashHomeDirectory, type SandboxNetworkMode } from '../policy/fingerprint.js'
import { validateContainerCwd, validateLockScopes, validateWorkspaceScript } from '../policy/scopes.js'
import { createContainerLifecycle } from './lifecycle.js'
import { createQuarantineLedger, type QuarantineEntry, type QuarantineLedger } from './quarantine.js'

/** Structured input passed by sandbox ability tools to execute one command or script. */
export interface SandboxRunRequest {
    readonly tid: string
    readonly role: AgentRole
    readonly owner: ContainerOwnerKey
    readonly assignment: string
    readonly workspaceId: string
    readonly toolchain: ToolchainName
    readonly command?: string
    readonly code?: string
    readonly file?: string
    readonly args?: readonly string[]
    readonly cwd?: string
    readonly lockScopes: readonly string[]
    readonly network: boolean
    readonly timeoutMs?: number
    readonly signal: AbortSignal
}

/** Structured result returned by sandbox tools and bounded by core ViewStore. */
export interface SandboxRunResult {
    readonly exit_code: number | null
    readonly timed_out: boolean
    readonly truncated: boolean
    readonly stdout: string
    readonly stderr: string
    readonly duration_ms: number
    readonly toolchain: ToolchainName
    readonly read_only: boolean
    readonly lock_scopes: readonly string[]
}

/** Non-sensitive operational status snapshot exposed via daemon.status and daemon.sandbox.status. */
export interface SandboxStatusSnapshot {
    readonly enabled: boolean
    readonly healthy: boolean
    readonly active_containers: number
    readonly quarantined_count: number
    readonly containers: SandboxContainerInfo[]
    readonly quarantined: QuarantineEntry[]
}

/** Summary returned after reconciling orphaned or quarantined containers for one Mixia home. */
export interface SandboxReconcileSummary {
    readonly cleaned: number
    readonly cleared_quarantine: number
    readonly remaining_quarantine: number
}

/** Options required to construct a host-owned sandbox manager bound to one Mixia home. */
export interface SandboxManagerOptions {
    readonly config: SandboxConfig
    readonly dataDir: string
    readonly storage: Storage | (() => Storage)
    readonly docker?: DockerClient
    readonly quarantine?: QuarantineLedger
    readonly instanceId?: string
    readonly onLog?: LogSink
}

/** Compute the effective timeout capped by both the toolchain ceiling and caller request. */
function resolveTimeout(requested: number | undefined, ceiling: number): number {
    if (requested === undefined) {
        return ceiling
    }
    return Math.min(requested, ceiling)
}

/** Validate host-level enablement and network ceilings before touching locks or Docker. */
function assertHostPolicy(config: SandboxConfig, toolchain: ToolchainName, network: boolean) {
    check(config.enabled, 'Sandbox execution is disabled in daemon.toml', 'DENIED')
    const policy = config.toolchains[toolchain]
    check(policy.enabled, `Sandbox toolchain "${toolchain}" is disabled in daemon.toml`, 'DENIED')
    check(
        !network || policy.allow_network,
        `Network access for sandbox toolchain "${toolchain}" is disabled by host policy`,
        'DENIED',
    )
    return policy
}

/** Remove all orphaned containers labeled for this Mixia home and clear resolved quarantine entries. */
export async function reconcileHomeContainers(params: {
    docker: DockerClient
    dataDir: string
    quarantine: QuarantineLedger
    cleanupTimeoutMs: number
    onLog?: LogSink
}): Promise<SandboxReconcileSummary> {
    const homeHash = hashHomeDirectory(resolve(params.dataDir))
    const listed = await params.docker.listByLabels(
        { [LABEL_MANAGED]: 'true', [LABEL_HOME_HASH]: homeHash },
        params.cleanupTimeoutMs,
    )
    let cleaned = 0
    for (const container of listed) {
        await params.docker.remove(container.id, true, params.cleanupTimeoutMs)
        params.quarantine.clearContainer(container.id)
        cleaned++
    }
    const existingIds = new Set(listed.map((item) => item.id))
    const staleEntries = params.quarantine.list().filter((entry) => !existingIds.has(entry.container_id))
    staleEntries.forEach((entry) => params.quarantine.clearContainer(entry.container_id))
    const cleared = staleEntries.length
    params.onLog?.({
        time: Date.now(),
        level: 'info',
        category: 'daemon',
        source: 'sandbox',
        message: 'Reconciled sandbox containers',
        data: { cleaned, cleared_quarantine: cleared },
    })
    return {
        cleaned,
        cleared_quarantine: cleared,
        remaining_quarantine: params.quarantine.list().length,
    }
}

/**
 * Assemble the complete host-owned Docker sandbox runtime bound to one Mixia home
 * and workspace storage, supplying execution hooks for mixia-core and tools for packs.
 */
export function createSandboxManager(options: SandboxManagerOptions) {
    const docker = options.docker ?? createDockerCliClient(options.config.docker_bin)
    const quarantine = options.quarantine ?? createQuarantineLedger()
    const homeHash = hashHomeDirectory(resolve(options.dataDir))
    const instanceId = options.instanceId ?? uuid()
    const lifecycle = createContainerLifecycle({
        config: options.config,
        docker,
        quarantine,
        homeHash,
        instanceId,
        onLog: options.onLog,
    })

    /** Resolve the live workspace storage service injected by the host runtime. */
    const getStorage = () => (typeof options.storage === 'function' ? options.storage() : options.storage)

    /** Execute one validated command inside the appropriate read/write workspace lock boundary. */
    async function run(request: SandboxRunRequest): Promise<SandboxRunResult> {
        const storage = getStorage()
        const policy = assertHostPolicy(options.config, request.toolchain, request.network)
        const { workspaceRoot, scopes } = await validateLockScopes(
            storage,
            request.workspaceId,
            request.lockScopes,
            request.role,
        )
        const cwd = await validateContainerCwd(workspaceRoot, request.cwd)
        const containerFile =
            request.file !== undefined
                ? await validateWorkspaceScript(workspaceRoot, request.file)
                : undefined
        const plan = buildExecCommand({
            toolchain: request.toolchain,
            command: request.command,
            code: request.code,
            file: containerFile,
            args: request.args,
        })
        const network: SandboxNetworkMode = request.network ? 'bridge' : 'none'
        const timeoutMs = resolveTimeout(request.timeoutMs, policy.timeout_ms)

        /** Prepare container and run command while locks are actively held. */
        const invoke = async (): Promise<SandboxRunResult> => {
            const startedAt = Date.now()
            const spec = buildContainerSpec({
                owner: request.owner,
                assignment: request.assignment,
                workspaceId: request.workspaceId,
                workspaceRoot,
                workspaceEpoch: lifecycle.workspaceEpoch(request.workspaceId),
                toolchain: request.toolchain,
                policy,
                user: options.config.user,
                network,
                scopes,
            })
            const outcome = await lifecycle.execute({
                tid: request.tid,
                spec,
                cwd,
                plan,
                timeoutMs,
                maxOutputBytes: policy.max_output_bytes,
                signal: request.signal,
            })
            request.signal.throwIfAborted()
            return {
                exit_code: outcome.exitCode,
                timed_out: outcome.timedOut,
                truncated: outcome.truncated,
                stdout: outcome.stdout,
                stderr: outcome.stderr,
                duration_ms: Math.max(0, Date.now() - startedAt),
                toolchain: request.toolchain,
                read_only: scopes.length === 0,
                lock_scopes: scopes.map((item) => item.scope),
            }
        }

        if (scopes.length > 0) {
            const lockTargets = scopes.map((item) => ({
                workspace_id: request.workspaceId,
                path: item.scope,
            }))
            return storage.locks.withWrites(request.tid, lockTargets, invoke)
        }
        return storage.locks.reading(request.workspaceId, invoke)
    }

    const lifecycleHooks: ExecutionLifecycleHooks = {
        onSlotRelease: lifecycle.onSlotRelease,
        onTaskStop: lifecycle.onTaskStop,
        onWorkspaceReplace: lifecycle.onWorkspaceReplace,
        describeOwner: lifecycle.describeOwner,
        close: lifecycle.closeAll,
    }

    /** Return non-sensitive operational status for daemon.status and daemon.sandbox.status. */
    function status(): SandboxStatusSnapshot {
        const active = lifecycle.listActive()
        const quarantined = quarantine.list()
        return {
            enabled: options.config.enabled,
            healthy: quarantined.length === 0,
            active_containers: active.length,
            quarantined_count: quarantined.length,
            containers: active,
            quarantined,
        }
    }

    /** Reconcile orphaned containers and stale quarantine entries for this home. */
    function reconcile() {
        return reconcileHomeContainers({
            docker,
            dataDir: options.dataDir,
            quarantine,
            cleanupTimeoutMs: options.config.cleanup_timeout_ms,
            onLog: options.onLog,
        })
    }

    return {
        config: options.config,
        docker,
        quarantine,
        run,
        lifecycleHooks,
        status,
        reconcile,
        close: lifecycle.closeAll,
    }
}

/** Exposes host-managed sandbox execution, hooks, status and reconciliation. */
export type SandboxManager = ReturnType<typeof createSandboxManager>
