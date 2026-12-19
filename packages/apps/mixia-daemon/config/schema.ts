import { z } from 'zod'
import { isLoopbackHost } from '../security/auth.js'

/** Default loopback host for the daemon HTTP and WebSocket gateway. */
export const DEFAULT_DAEMON_HOST = '127.0.0.1'

/** Default TCP port for the daemon HTTP and WebSocket gateway. */
export const DEFAULT_DAEMON_PORT = 4789

const nonempty = z.string().trim().min(1)
const workspaceId = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/)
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
    workspace: workspaceId.default('default'),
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

/** Validates the complete daemon.toml file with strict unknown-key rejection. */
export const daemonTomlSchema = z.strictObject({
    network: networkSchema.default(() => networkSchema.parse({})),
    supervisor: supervisorSchema.default(() => supervisorSchema.parse({})),
})

/** Validated network listener and WebSocket gateway settings. */
export type NetworkConfig = z.infer<typeof networkSchema>

/** Validated process supervision, heartbeat, drain and restart policy settings. */
export type SupervisorConfig = z.infer<typeof supervisorSchema>

/** Validated root daemon.toml configuration structure. */
export type DaemonTomlConfig = z.infer<typeof daemonTomlSchema>

/** Render a default daemon.toml file incorporating optional initialization overrides. */
export function defaultDaemonToml(
    options: { host?: string; port?: number; allowRemote?: boolean; workspace?: string } = {},
): string {
    const host = options.host ?? DEFAULT_DAEMON_HOST
    const port = options.port ?? DEFAULT_DAEMON_PORT
    const allowRemote = options.allowRemote ?? false
    const workspace = options.workspace ?? 'default'
    return [
        '[network]',
        `host = "${host}"`,
        `port = ${port}`,
        `allow_remote = ${allowRemote}`,
        'max_body_bytes = 16777216',
        'max_ws_clients = 64',
        'max_client_buffered_bytes = 4194304',
        'ws_ticket_ttl_ms = 30000',
        'ws_ping_interval_ms = 30000',
        '',
        '[supervisor]',
        `workspace = "${workspace}"`,
        'startup_timeout_ms = 10000',
        'heartbeat_interval_ms = 5000',
        'heartbeat_timeout_ms = 3000',
        'max_missed_heartbeats = 3',
        'drain_timeout_ms = 15000',
        'kill_grace_ms = 5000',
        'restart_base_ms = 500',
        'restart_max_ms = 30000',
        'max_restarts = 5',
        'restart_window_ms = 60000',
        'stable_ms = 30000',
        'stderr_buffer_lines = 200',
        '',
    ].join('\n')
}
