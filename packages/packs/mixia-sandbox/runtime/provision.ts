import type { LogSink } from 'mixia-core'
import type { SandboxConfig } from '../config/schema.js'
import { buildCreateArgs, type WorkspaceMountOverride } from '../docker/args.js'
import type { DockerClient } from '../docker/client.js'
import { buildCreatePayload } from '../docker/payload.js'
import { mapHostPath, type MountController, type PreparedStage } from '../mount/controller.js'
import { fingerprintWithScopes, type ContainerSpec } from '../policy/fingerprint.js'
import { logSandbox, terminateContainer, type ManagedContainer } from './teardown.js'

/** Minimal dependencies required to provision and tear down one managed container. */
export interface ProvisionDeps {
    readonly config: SandboxConfig
    readonly dataDir: string
    readonly docker: DockerClient
    readonly homeHash: string
    readonly instanceId: string
    readonly onLog?: LogSink
}

/** Map local container paths to Docker host paths when host_data_dir is configured. */
function resolveHostSpec(spec: ContainerSpec, dataDir: string, hostDataDir?: string): ContainerSpec {
    if (!hostDataDir) {
        return spec
    }
    return {
        ...spec,
        workspaceRoot: mapHostPath(spec.workspaceRoot, dataDir, hostDataDir),
        ...(spec.globalRoot !== undefined
            ? { globalRoot: mapHostPath(spec.globalRoot, dataDir, hostDataDir) }
            : {}),
        scopes: spec.scopes.map((item) => ({
            ...item,
            hostPath: mapHostPath(item.hostPath, dataDir, hostDataDir),
        })),
    }
}

/** Create one stopped container via the fastest supported DockerClient transport method. */
function createDockerContainer(
    deps: ProvisionDeps,
    spec: ContainerSpec,
    mountOverride?: WorkspaceMountOverride,
): Promise<string> {
    const mapped = resolveHostSpec(spec, deps.dataDir, deps.config.host_data_dir)
    if (deps.docker.createFromSpec) {
        const payload = buildCreatePayload(mapped, deps.homeHash, deps.instanceId, mountOverride)
        return deps.docker.createFromSpec(payload, undefined)
    }
    const args = buildCreateArgs(mapped, deps.homeHash, deps.instanceId, mountOverride)
    return deps.docker.create(args, undefined)
}

/** Provision and start a fresh container, setting up an rslave staging mount when enabled. */
export async function provisionManagedContainer(params: {
    deps: ProvisionDeps
    mount?: MountController
    tid: string
    spec: ContainerSpec
    fingerprint: string
    baseFingerprint: string
}): Promise<ManagedContainer> {
    const { deps, mount, tid, spec, fingerprint, baseFingerprint } = params
    let stage: PreparedStage | undefined
    let id: string | undefined
    try {
        if (mount) {
            stage = await mount.prepareStage(spec.ownerKey, spec.workspaceRoot)
        }
        const override: WorkspaceMountOverride | undefined = stage
            ? { source: stage.mountSourcePath, propagation: stage.propagation }
            : undefined
        id = await createDockerContainer(deps, spec, override)
        await deps.docker.start(id, undefined)
        if (stage && mount && spec.scopes.length > 0) {
            await mount.syncScopes(stage, [], spec.scopes)
        }
    } catch (error) {
        if (id) {
            await terminateContainer(deps.docker, id, deps.config.cleanup_timeout_ms)
        }
        if (stage && mount) {
            await mount.teardownStage(stage, spec.scopes).catch(() => undefined)
        }
        throw error
    }
    const scopes = spec.scopes.map((item) => item.scope)
    logSandbox(deps.onLog, 'info', 'Started sandbox container', {
        owner: spec.ownerKey,
        container_id: id,
        workspace_id: spec.workspaceId,
        toolchain: spec.toolchain,
        read_only: scopes.length === 0,
        mount_mode: stage ? 'rslave' : 'recreate',
    })
    return {
        id,
        ownerKey: spec.ownerKey,
        tid,
        workspaceId: spec.workspaceId,
        toolchain: spec.toolchain,
        fingerprint,
        baseFingerprint,
        scopes,
        resolvedScopes: spec.scopes,
        stage,
        state: 'running',
    }
}

/** Kill and remove a managed container, then unmount its host rslave staging directory if present. */
export async function teardownManagedContainer(
    deps: ProvisionDeps,
    mount: MountController | undefined,
    record: ManagedContainer,
): Promise<{ ok: true } | { ok: false; reason: string }> {
    const outcome = await terminateContainer(deps.docker, record.id, deps.config.cleanup_timeout_ms)
    if (!outcome.ok) {
        return outcome
    }
    if (!record.stage || !mount) {
        return { ok: true }
    }
    try {
        await mount.teardownStage(record.stage, record.resolvedScopes)
        return { ok: true }
    } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
}

/** Sync live rslave writable submounts in place on a warm running container. */
export async function syncLiveContainerScopes(
    deps: ProvisionDeps,
    mount: MountController,
    existing: ManagedContainer,
    spec: ContainerSpec,
    fingerprint: string,
): Promise<boolean> {
    if (!existing.stage) {
        return false
    }
    try {
        await mount.syncScopes(existing.stage, existing.resolvedScopes, spec.scopes)
        existing.fingerprint = fingerprint
        existing.scopes = spec.scopes.map((item) => item.scope)
        existing.resolvedScopes = spec.scopes
        clearTimeout(existing.idleTimer)
        existing.idleTimer = undefined
        return true
    } catch (error) {
        logSandbox(deps.onLog, 'warn', 'Live mount sync failed; recreating container', {
            owner: existing.ownerKey,
            container_id: existing.id,
            error: error instanceof Error ? error.message : String(error),
        })
        return false
    }
}

/** Revoke all live rslave writable scopes when idling a slot container, updating its digest. */
export async function clearLiveContainerScopes(
    mount: MountController,
    record: ManagedContainer,
): Promise<boolean> {
    if (!record.stage) {
        return false
    }
    try {
        await mount.clearScopes(record.stage, record.resolvedScopes)
        record.scopes = []
        record.resolvedScopes = []
        record.fingerprint = fingerprintWithScopes(record.baseFingerprint, [])
        return true
    } catch {
        return false
    }
}
