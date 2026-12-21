import type { ContainerSpec } from '../policy/fingerprint.js'
import { buildContainerLabels, type WorkspaceMountOverride } from './args.js'

/** Structured bind mount specification accepted by Docker Engine POST /containers/create. */
export interface DockerMountPayload {
    readonly Type: 'bind'
    readonly Source: string
    readonly Target: string
    readonly ReadOnly: boolean
    readonly BindOptions?: { readonly Propagation: 'rslave' }
}

/** Complete JSON request body for Docker Engine POST /containers/create. */
export interface DockerCreatePayload {
    readonly Image: string
    readonly User: string
    readonly WorkingDir: string
    readonly Env: readonly string[]
    readonly Cmd: readonly string[]
    readonly Labels: Readonly<Record<string, string>>
    readonly HostConfig: {
        readonly Init: boolean
        readonly ReadonlyRootfs: boolean
        readonly CapDrop: readonly string[]
        readonly SecurityOpt: readonly string[]
        readonly Memory: number
        readonly MemorySwap: number
        readonly NanoCpus: number
        readonly PidsLimit: number
        readonly NetworkMode: string
        readonly Tmpfs: Readonly<Record<string, string>>
        readonly Mounts: readonly DockerMountPayload[]
    }
}

const BYTES_PER_MIB = 1024 * 1024
const NANOCPUS_PER_CPU = 1_000_000_000

/** Build the ordered Docker Engine Mounts array for either portable recreate or Linux rslave staging. */
function buildMounts(
    spec: ContainerSpec,
    mountOverride?: WorkspaceMountOverride,
): readonly DockerMountPayload[] {
    const globalMount: DockerMountPayload[] = spec.globalRoot
        ? [
              {
                  Type: 'bind',
                  Source: spec.globalRoot,
                  Target: '/global',
                  ReadOnly: true,
              },
          ]
        : []
    if (mountOverride) {
        return [
            {
                Type: 'bind',
                Source: mountOverride.source,
                Target: '/workspace',
                ReadOnly: true,
                BindOptions: { Propagation: mountOverride.propagation },
            },
            ...globalMount,
        ]
    }
    return [
        {
            Type: 'bind',
            Source: spec.workspaceRoot,
            Target: '/workspace',
            ReadOnly: true,
        },
        ...globalMount,
        ...spec.scopes.map((item) => ({
            Type: 'bind' as const,
            Source: item.hostPath,
            Target: item.containerPath,
            ReadOnly: false,
        })),
    ]
}

/**
 * Construct a hardened Docker Engine API `POST /containers/create` JSON payload.
 * Mirrors `buildCreateArgs` identically for unprivileged execution, resource caps,
 * read-only rootfs, zero host env and either static or rslave-propagated mounts.
 */
export function buildCreatePayload(
    spec: ContainerSpec,
    homeHash: string,
    instanceId: string,
    mountOverride?: WorkspaceMountOverride,
): DockerCreatePayload {
    const memoryBytes = spec.memoryMb * BYTES_PER_MIB
    const tmpfsOptions = `rw,nosuid,nodev,size=${spec.tmpfsMb}m`
    return {
        Image: spec.image,
        User: spec.user,
        WorkingDir: '/workspace',
        Env: ['HOME=/scratch', 'TMPDIR=/tmp', 'LANG=C.UTF-8', 'PYTHONDONTWRITEBYTECODE=1'],
        Cmd: ['sleep', 'infinity'],
        Labels: buildContainerLabels(spec, homeHash, instanceId),
        HostConfig: {
            Init: true,
            ReadonlyRootfs: true,
            CapDrop: ['ALL'],
            SecurityOpt: ['no-new-privileges:true'],
            Memory: memoryBytes,
            MemorySwap: memoryBytes,
            NanoCpus: Math.round(spec.cpus * NANOCPUS_PER_CPU),
            PidsLimit: spec.pidsLimit,
            NetworkMode: spec.network,
            Tmpfs: {
                '/tmp': tmpfsOptions,
                '/scratch': tmpfsOptions,
            },
            Mounts: buildMounts(spec, mountOverride),
        },
    }
}
