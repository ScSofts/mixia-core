import { z } from 'zod'

/** Authoritative list of supported sandbox execution toolchains. */
export const TOOLCHAIN_NAMES = ['bash', 'python', 'node'] as const

/** Identifies one configured sandbox execution toolchain. */
export type ToolchainName = (typeof TOOLCHAIN_NAMES)[number]

/** Default container images used when a toolchain policy omits an explicit image override. */
export const DEFAULT_TOOLCHAIN_IMAGES: Readonly<Record<ToolchainName, string>> = {
    bash: 'debian:bookworm-slim',
    python: 'python:3.12-slim',
    node: 'node:22-slim',
}

const nonempty = z.string().trim().min(1)
const imageName = z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/, 'Invalid container image name')
const userSpec = z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_.-]+(:[A-Za-z0-9_.-]+)?$/, 'Invalid container user')
const positiveInt = z.int().positive()

/** Build a strict Zod schema for one toolchain's independent resource and network policy. */
function createToolchainSchema(defaultImage: string) {
    return z.strictObject({
        enabled: z.boolean().default(true),
        image: imageName.default(defaultImage),
        memory_mb: positiveInt.min(64).max(65_536).default(512),
        cpus: z.number().min(0.1).max(64).default(1),
        pids_limit: positiveInt.min(16).max(4096).default(128),
        tmpfs_mb: positiveInt.min(8).max(4096).default(64),
        timeout_ms: positiveInt.min(1000).max(600_000).default(60_000),
        allow_network: z.boolean().default(false),
        max_output_bytes: positiveInt
            .min(1024)
            .max(16 * 1024 * 1024)
            .default(1024 * 1024),
    })
}

/** Validates independent policy settings for the Bash sandbox toolchain. */
export const bashToolchainSchema = createToolchainSchema(DEFAULT_TOOLCHAIN_IMAGES.bash)

/** Validates independent policy settings for the Python sandbox toolchain. */
export const pythonToolchainSchema = createToolchainSchema(DEFAULT_TOOLCHAIN_IMAGES.python)

/** Validates independent policy settings for the Node.js sandbox toolchain. */
export const nodeToolchainSchema = createToolchainSchema(DEFAULT_TOOLCHAIN_IMAGES.node)

/** Validates the [sandbox.toolchains] configuration table. */
export const toolchainsSchema = z.strictObject({
    bash: bashToolchainSchema.default(() => bashToolchainSchema.parse({})),
    python: pythonToolchainSchema.default(() => pythonToolchainSchema.parse({})),
    node: nodeToolchainSchema.default(() => nodeToolchainSchema.parse({})),
})

/** Supported Docker Engine client transport strategies. */
export const SANDBOX_TRANSPORTS = ['auto', 'socket', 'cli'] as const

/** Identifies how mixia-sandbox communicates with Docker Engine. */
export type SandboxTransport = (typeof SANDBOX_TRANSPORTS)[number]

/** Supported writable lock-scope mount strategies. */
export const SANDBOX_MOUNT_MODES = ['auto', 'rslave', 'recreate'] as const

/** Identifies whether RO/RW scope changes use live Linux rslave mounts or container recreation. */
export type SandboxMountMode = (typeof SANDBOX_MOUNT_MODES)[number]

/**
 * Validates the root [sandbox] configuration table in daemon.toml.
 * Disabled by default so homes without Docker keep working until explicitly enabled.
 */
export const sandboxConfigSchema = z.strictObject({
    enabled: z.boolean().default(false),
    transport: z.enum(SANDBOX_TRANSPORTS).default('auto'),
    docker_bin: nonempty.default('docker'),
    docker_socket: nonempty.default('/var/run/docker.sock'),
    mount_mode: z.enum(SANDBOX_MOUNT_MODES).default('auto'),
    host_data_dir: nonempty.optional(),
    user: userSpec.default('65532:65532'),
    cleanup_timeout_ms: positiveInt.min(1000).max(120_000).default(10_000),
    container_idle_ms: positiveInt.min(1000).max(3_600_000).default(60_000),
    toolchains: toolchainsSchema.default(() => toolchainsSchema.parse({})),
})

/** Validated resource, image and network policy for one sandbox toolchain. */
export type ToolchainPolicy = z.infer<typeof bashToolchainSchema>

/** Validated root sandbox configuration structure shared by runtime and TOML generation. */
export type SandboxConfig = z.infer<typeof sandboxConfigSchema>

/** Return validated default sandbox configuration derived directly from the runtime schema. */
export function defaultSandboxConfig(): SandboxConfig {
    return sandboxConfigSchema.parse({})
}
