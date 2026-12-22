import type { ContainerSpec } from '../policy/fingerprint.js'
import type { ResolvedScope } from '../policy/scopes.js'

/** Docker label key marking containers created and owned by mixia-sandbox. */
export const LABEL_MANAGED = 'mixia.managed'

/** Docker label key scoping containers to one hashed Mixia data directory. */
export const LABEL_HOME_HASH = 'mixia.home_hash'

/** Docker label key identifying the daemon instance that spawned the container. */
export const LABEL_INSTANCE_ID = 'mixia.instance_id'

/** Docker label key recording the worker slot or kernel task owner key. */
export const LABEL_OWNER = 'mixia.owner'

/** Docker label key recording the mounted workspace identifier. */
export const LABEL_WORKSPACE = 'mixia.workspace_id'

/** Docker label key recording the configured toolchain name. */
export const LABEL_TOOLCHAIN = 'mixia.toolchain'

/** Format one Docker --mount CSV key=value field, quoting the entire entry when needed. */
function mountOption(key: string, value: string): string {
    const entry = `${key}=${value}`
    if (!/[,"\r\n]/.test(entry)) {
        return entry
    }
    return `"${entry.replaceAll('"', '""')}"`
}

/** Optional host-staged rslave mount replacing direct workspace and scope bind mounts. */
export interface WorkspaceMountOverride {
    readonly source: string
    readonly propagation: 'rslave'
}

/** Build one Docker --mount bind specification for a workspace or writable scope directory. */
function bindMountArg(source: string, target: string, readonly: boolean, propagation?: 'rslave'): string {
    const base = `type=bind,${mountOption('source', source)},${mountOption('target', target)}`
    const withRo = readonly ? `${base},readonly` : base
    return propagation ? `${withRo},bind-propagation=${propagation}` : withRo
}

/** Build the ownership labels attached to every sandbox container for reconciliation. */
export function buildContainerLabels(
    spec: ContainerSpec,
    homeHash: string,
    instanceId: string,
): Record<string, string> {
    return {
        [LABEL_MANAGED]: 'true',
        [LABEL_HOME_HASH]: homeHash,
        [LABEL_INSTANCE_ID]: instanceId,
        [LABEL_OWNER]: spec.ownerKey,
        [LABEL_WORKSPACE]: spec.workspaceId,
        [LABEL_TOOLCHAIN]: spec.toolchain,
    }
}

/** Convert container labels into --label key=value CLI arguments. */
function labelArgs(labels: Readonly<Record<string, string>>): string[] {
    return Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`])
}

/** Convert validated writable lock scopes into Docker --mount arguments. */
function scopeMountArgs(scopes: readonly ResolvedScope[]): string[] {
    return scopes.flatMap((item) => ['--mount', bindMountArg(item.hostPath, item.containerPath, false)])
}

/** Build the workspace, read-only global and writable scope --mount CLI arguments. */
function workspaceMountArgs(spec: ContainerSpec, mountOverride?: WorkspaceMountOverride): string[] {
    const globalMount = spec.globalRoot ? ['--mount', bindMountArg(spec.globalRoot, '/global', true)] : []
    if (mountOverride) {
        return [
            '--mount',
            bindMountArg(mountOverride.source, '/workspace', true, mountOverride.propagation),
            ...globalMount,
        ]
    }
    return [
        '--mount',
        bindMountArg(spec.workspaceRoot, '/workspace', true),
        ...globalMount,
        ...scopeMountArgs(spec.scopes),
    ]
}

/**
 * Construct hardened `docker create` arguments for one sandbox container.
 * Runs unprivileged with read-only rootfs, dropped capabilities, bounded tmpfs scratch,
 * disabled swap, PID/CPU/memory caps, zero host env and read-only /workspace by default.
 */
export function buildCreateArgs(
    spec: ContainerSpec,
    homeHash: string,
    instanceId: string,
    mountOverride?: WorkspaceMountOverride,
): string[] {
    const labels = buildContainerLabels(spec, homeHash, instanceId)
    return [
        'create',
        '--init',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges:true',
        '--user',
        spec.user,
        '--memory',
        `${spec.memoryMb}m`,
        '--memory-swap',
        `${spec.memoryMb}m`,
        '--cpus',
        String(spec.cpus),
        '--pids-limit',
        String(spec.pidsLimit),
        '--network',
        spec.network,
        '--tmpfs',
        `/tmp:rw,nosuid,nodev,size=${spec.tmpfsMb}m`,
        '--tmpfs',
        `/scratch:rw,nosuid,nodev,size=${spec.tmpfsMb}m`,
        '-e',
        'HOME=/scratch',
        '-e',
        'TMPDIR=/tmp',
        '-e',
        'LANG=C.UTF-8',
        '-e',
        'PYTHONDONTWRITEBYTECODE=1',
        '-w',
        '/workspace',
        ...labelArgs(labels),
        ...workspaceMountArgs(spec, mountOverride),
        spec.image,
        'sleep',
        'infinity',
    ]
}

/** Command specification passed to `docker exec` for a single Bash, Python or Node.js run. */
export interface ExecCommandPlan {
    readonly argv: readonly string[]
    readonly stdin: string
}

/** Build the container-internal command argv and stdin payload for one toolchain execution. */
export function buildExecCommand(input: {
    toolchain: 'bash' | 'python' | 'node'
    command?: string
    code?: string
    file?: string
    args?: readonly string[]
}): ExecCommandPlan {
    const extra = input.args ?? []
    if (input.toolchain === 'bash') {
        return { argv: ['bash', '-s'], stdin: (input.command ?? '') + '\n' }
    }
    const binary = input.toolchain === 'python' ? 'python3' : 'node'
    if (input.file !== undefined) {
        return { argv: [binary, input.file, ...extra], stdin: '' }
    }
    return { argv: [binary, '-', ...extra], stdin: input.code ?? '' }
}

/** Build `docker exec` CLI arguments for running one command inside an active container. */
export function buildExecArgs(containerId: string, cwd: string, plan: ExecCommandPlan): string[] {
    return ['exec', '-i', '-w', cwd, containerId, ...plan.argv]
}

/** Build `docker ps` filter arguments selecting managed containers matching exact labels. */
export function buildLabelFilterArgs(labels: Readonly<Record<string, string>>): string[] {
    const filters = Object.entries(labels).flatMap(([key, value]) => ['--filter', `label=${key}=${value}`])
    return ['ps', '-a', '--no-trunc', '--format', '{{.ID}}\t{{.State}}\t{{.Labels}}', ...filters]
}
