import { z } from 'zod'
import { hostDefaults } from 'mixia-config'
import { LOG_LEVELS, workspaceId } from 'mixia-core'
import { defaultSandboxConfig, sandboxConfigSchema, type SandboxConfig } from 'mixia-sandbox'
import { rpcError } from 'mixia-rpc'
import { stringify } from 'smol-toml'
import { isLoopbackHost } from '../security/auth.js'

/** Default loopback host for the daemon HTTP and WebSocket gateway. */
export const DEFAULT_DAEMON_HOST = '127.0.0.1'

/** Default TCP port for the daemon HTTP and WebSocket gateway. */
export const DEFAULT_DAEMON_PORT = 4789

/** Default maximum size in bytes per rotated log file (10 MiB). */
export const DEFAULT_LOG_MAX_FILE_BYTES = 10 * 1024 * 1024

/** Default number of log versions retained per category (.log, .log.1, .log.2). */
export const DEFAULT_LOG_MAX_FILES = 3

const nonempty = z.string().trim().min(1)
const positiveInt = z.int().positive()
const nonNegInt = z.int().nonnegative()

const tlsSchema = z.strictObject({
    cert: nonempty,
    key: nonempty,
})

/** Validates the [network] table in daemon.toml. */
export const networkSchema = z
    .strictObject({
        host: nonempty.default(DEFAULT_DAEMON_HOST),
        port: z.int().min(0).max(65535).default(DEFAULT_DAEMON_PORT),
        allow_remote: z.boolean().default(false),
        max_body_bytes: positiveInt.default(16 * 1024 * 1024),
        max_ws_clients: positiveInt.default(64),
        max_client_buffered_bytes: positiveInt.default(4 * 1024 * 1024),
        ws_ticket_ttl_ms: positiveInt.default(30_000),
        ws_ping_interval_ms: positiveInt.default(30_000),
        tls: tlsSchema.optional(),
    })
    .refine((net) => isLoopbackHost(net.host) || net.allow_remote, {
        message: 'Binding to a non-loopback host requires network.allow_remote = true',
    })

/** Validates the [supervisor] table in daemon.toml. */
export const supervisorSchema = z.strictObject({
    workspace: workspaceId.default(hostDefaults.workspace),
    startup_timeout_ms: positiveInt.default(10_000),
    heartbeat_interval_ms: positiveInt.default(5_000),
    heartbeat_timeout_ms: positiveInt.default(3_000),
    max_missed_heartbeats: positiveInt.default(3),
    drain_timeout_ms: nonNegInt.default(15_000),
    kill_grace_ms: nonNegInt.default(5_000),
    restart_base_ms: positiveInt.default(500),
    restart_max_ms: positiveInt.default(30_000),
    max_restarts: positiveInt.default(5),
    restart_window_ms: positiveInt.default(60_000),
    stable_ms: positiveInt.default(30_000),
    stderr_buffer_lines: positiveInt.default(200),
})

/** Validates the [logging] table in daemon.toml with 10 MiB / 3-version defaults. */
export const loggingSchema = z.strictObject({
    level: z.enum(LOG_LEVELS).default('info'),
    max_file_bytes: positiveInt.min(1024).default(DEFAULT_LOG_MAX_FILE_BYTES),
    max_files: positiveInt.max(50).default(DEFAULT_LOG_MAX_FILES),
})

/** Validates the complete daemon.toml file with strict unknown-key rejection. */
export const daemonTomlSchema = z.strictObject({
    network: networkSchema.default(() => networkSchema.parse({})),
    supervisor: supervisorSchema.default(() => supervisorSchema.parse({})),
    logging: loggingSchema.default(() => loggingSchema.parse({})),
    sandbox: sandboxConfigSchema.default(() => defaultSandboxConfig()),
})

/** Validated network listener and WebSocket gateway settings. */
export type NetworkConfig = z.infer<typeof networkSchema>

/** Validated process supervision, heartbeat, drain and restart policy settings. */
export type SupervisorConfig = z.infer<typeof supervisorSchema>

/** Validated centralized rotating file logging settings. */
export type LoggingConfig = z.infer<typeof loggingSchema>

/** Validated Docker sandbox execution policy settings. */
export type { SandboxConfig }

/** Validated root daemon.toml configuration structure. */
export type DaemonTomlConfig = z.infer<typeof daemonTomlSchema>

/** Listener and workspace flags shared by initialization and startup. Port zero requests an ephemeral port. */
export interface DaemonSettingsOverrides {
    host?: string
    port?: number
    allowRemote?: boolean
    workspace?: string
}

/** Apply only supported flags and enforce the same bind policy on generated and loaded settings. */
export function resolveDaemonSettings(options: DaemonSettingsOverrides, base = daemonTomlSchema.parse({})) {
    const parsed = daemonTomlSchema.safeParse({
        network: {
            ...base.network,
            host: options.host ?? base.network.host,
            port: options.port ?? base.network.port,
            allow_remote: options.allowRemote ?? base.network.allow_remote,
        },
        supervisor: { ...base.supervisor, workspace: options.workspace ?? base.supervisor.workspace },
        logging: base.logging,
        sandbox: base.sandbox,
    })
    if (!parsed.success) {
        throw rpcError('CONFIG', parsed.error.issues[0]?.message ?? 'Invalid daemon configuration')
    }
    return parsed.data
}

/** Serialize validated schema defaults and initialization flags, excluding credentials and host paths. */
export function defaultDaemonToml(options: DaemonSettingsOverrides = {}): string {
    return stringify(resolveDaemonSettings(options))
}
