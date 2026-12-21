# Mixia Daemon (`mixia-daemon`)

`mixia-daemon` is the direct local management process hosting `mixia-core` and supervising dedicated kernel processes and reusable pooled worker processes:

- **Home initialization (`init`)** generates TOML from validated runtime settings and worker presets, installs editable starter files, and creates the private daemon directory. Repeating initialization preserves existing files.
- **Direct runtime, kernel & worker process management**: By default (`mode: "direct"`), the daemon embeds `mixia-core` directly without spawning an intermediate `mixia-cli` process, directly managing dedicated `kernel.js` processes and reusable pooled `worker.js` processes whose context and ability permissions are replaced on each task assignment. In direct mode, `mixia-core` shares the daemon process and event loop (while agent loops and inference run in isolated child processes), so daemon-level crash/hang restarts rely on an external process manager (e.g., `systemd` or `launchd`). Explicitly registered `external` core targets remain supported over `mixia-rpc` stdio when in-daemon core process isolation and automatic restarts are desired.
- **Graceful drain & safe recovery**: Drains active kernels and shuts down all kernel and idle worker child processes on restart, shutdown, or version switch. Runs pre-spawn and post-start reconcilers (stale `.cli.pid` cleanup, orphaned Docker sandbox container removal, and interrupted-session discovery) and **never replays interrupted side effects automatically**—clients inspect `daemon.recovery.list` and explicitly call `session.resume`.
- **Docker sandbox execution (`[sandbox]` in `daemon.toml`)**: Always active. Binds one hardened Docker container per occupied worker slot and one strictly read-only workspace container per active kernel (with writable container `tmpfs` at `/tmp` and `/scratch`), enforcing Bash, Python and Node.js policies independently and blocking `WORKSPACE.md` / `workspace-config.toml` writes inside containers. Uses the direct Docker Engine Unix socket (`transport = "auto"`) and Linux `rslave` live RO ↔ RW mount switching (`mount_mode = "auto"`) when available (with portable container-recreation fallback), quarantines failed teardowns, and reconciles orphaned containers and stale `.sandbox-mounts/` on startup/restart.
- **Core version registry & atomic switching**: Tracks the active target (`local` direct runtime by default, plus optional registered external targets) in `versions.json` with automatic rollback on startup failure. Overwriting or removing the active or currently running version ID is rejected with `BUSY`.
- **Model settings** live in [`$DATA_DIR/config.toml`](configuration.md#model-provider) (`[provider]` and optional `[models.<id>]` profiles with per-model context windows and `reasoning_effort`). The daemon reads configuration on startup or `daemon.restart` and forwards the private provider routing bundle via IPC to kernel and worker processes. Clients can inspect profiles with `model.list` and switch models or reasoning effort live with `model.switch`.
- **Centralized size-bounded operational logging (`$DATA_DIR/logs/`)**: All daemon, kernel and worker operational logs are written exclusively by the daemon into category directories (`logs/daemon/`, `logs/kernels/`, `logs/workers/`) as redacted JSON Lines. Kernel and worker processes forward structured IPC logs and `stderr` to the daemon. Configured under `[logging]` in `daemon.toml` (default `level = "info"`, `max_file_bytes = 10485760` / 10 MiB, `max_files = 3` retaining `.log`, `.log.1`, `.log.2` and deleting the oldest file when rotating). Logging is best-effort so disk write errors never crash active tasks; write failures increment `logging.failed_writes` in `daemon.status` and emit rate-limited stderr warnings (it is not a durable audit log).
- **Authenticated multi-client HTTP + WebSocket JSON-RPC 2.0 gateway**: Supports concurrent clients with isolated request ID spaces, bearer authentication, single-use WebSocket tickets, live `runtime.event` and `daemon.event` push fan-out, subscription filtering, and slow-client eviction.

## Quick Start

Run the `daemon` script from the repository root after installing dependencies with Yarn Classic.
It builds the workspaces and launches the daemon.

```bash
DATA_DIR="$PWD/.mixia"
yarn daemon init --path "$DATA_DIR"
yarn daemon run --path "$DATA_DIR" --detach
yarn daemon status
```

With npm, use `--` to forward the command and its flags.

```bash
DATA_DIR="$PWD/.mixia"
MIXIA_HOME="$DATA_DIR" npm run daemon -- init
MIXIA_HOME="$DATA_DIR" npm run daemon -- run --detach
npm run --silent daemon -- status
```

Expect an initialization message on stderr, followed by two JSON records on stdout.
The first confirms that the background daemon started. The second reports its current state.
Check that both records show the same daemon PID and `"state":"ready"`.

## Manage a local daemon

| Yarn Classic | npm alternative | Behavior |
|---|---|---|
| `yarn daemon init` | `npm run daemon -- init` | Create missing files without starting the daemon. |
| `yarn daemon run` | `npm run daemon -- run` | Run in the foreground. Ctrl+C triggers graceful shutdown. |
| `yarn daemon run --detach` | `npm run daemon -- run --detach` | Start in the background and return a JSON snapshot once ready. |
| `yarn daemon status` | `npm run --silent daemon -- status` | Report the daemon PID, actual listener URL, core PID and health as JSON. A stopped home reports `running: false`. |
| `yarn daemon restart` | `npm run daemon -- restart` | Validate configuration, stop the current daemon if running and launch a new background process. |
| `yarn daemon stop` | `npm run daemon -- stop` | Drain the core, close the listener and wait for the daemon lease to be released. Safe to repeat. |
| `yarn daemon logs` | `npm run --silent daemon -- logs` | Read filtered recent logs from `$DATA_DIR/logs/` (`--category`, `--level`, `--limit`). Works even when stopped. |

Every command accepts `--path` (or `-p`). An explicit path takes precedence over `MIXIA_HOME`.
Without either, `init` and `run` use `$PWD/.mixia`. The management commands use the most recent
successful launch from the current working directory, falling back to `$PWD/.mixia`.
The CLI keeps that selection under `~/.mixia/run/`. Specify a path when managing multiple homes.

Use `yarn daemon status` or `npm run --silent daemon -- status` for JSON without package manager banners.
The repository's `.yarnrc` silences Yarn Classic's wrapper messages for all scripts. Script output still passes through.
Local management uses authenticated JSON-RPC on a private named pipe or Unix socket. It remains available if
you edit the gateway port or TLS settings. CLI `restart` replaces the entire daemon. The gateway's
`daemon.restart` method restarts only the supervised core.

Edit `$DATA_DIR/daemon/daemon.toml` to set `network.host`, `network.port`, `network.allow_remote`
and `supervisor.workspace`. Set `network.port` to zero for an automatically assigned port.
Use the active target in `daemon/versions.json` for the core entry point. These settings have
no command-line overrides. Use `init` in place of the former `--init` flag.

Startup diagnostics and the listen URL/token file path go to `stderr`. The bearer token value is never printed to `stdout` or `stderr`.

### Expected command output

These examples use `/home/sam/mixia/.mixia` and the default port. Substitute your actual home and listener URL.
Process IDs, timestamps and uptime values change on each run. JSON is formatted here for readability.

**Initialize** with `yarn daemon init --path "$DATA_DIR"`. The command prints the home path and exits.

```text
Initialized Mixia home /home/sam/mixia/.mixia
```

**Run in the foreground** with `yarn daemon run --path "$DATA_DIR"`. The process stays attached to the terminal.
Use another terminal for management commands, or press Ctrl+C before trying detached mode.

```text
mixia-daemon listening on http://127.0.0.1:4789 (home: /home/sam/mixia/.mixia)
mixia-daemon bearer token file: /home/sam/mixia/.mixia/daemon/auth.token
```

**Run in the background** with `yarn daemon run --path "$DATA_DIR" --detach`. The shell returns once the
gateway and the local management channel are ready. This is an excerpt of the startup record.

```json
{"running":true,"pid":10272,"url":"http://127.0.0.1:4789","home":"/home/sam/mixia/.mixia","state":"ready","mode":"direct","core_pid":10272}
```

**Inspect the running daemon** with `yarn daemon status`. The complete record includes the most recent
core heartbeat and operational log write health. Use `url` to connect, especially when `network.port = 0`.

```json
{
  "running": true,
  "home": "/home/sam/mixia/.mixia",
  "pid": 10272,
  "url": "http://127.0.0.1:4789",
  "state": "ready",
  "mode": "direct",
  "active_version": "local",
  "running_version": "local",
  "core_pid": 10272,
  "daemon_uptime_ms": 1744,
  "core_uptime_ms": 1739,
  "last_heartbeat": {
    "status": "ok",
    "time": 1797752408427,
    "uptime_ms": 7,
    "active_tasks": 0,
    "pending_permissions": 0
  },
  "missed_heartbeats": 0,
  "restarts": 0,
  "crashes_in_window": 0,
  "circuit_open": false,
  "recoverable_sessions": 0,
  "connected_clients": 0,
  "logging": {
    "failed_writes": 0,
    "last_error": null
  }
}
```

**Reload configuration** with `yarn daemon restart`. The excerpt below shows the new daemon and core PIDs.
Reconnect clients using the returned URL. If configuration validation fails, the existing daemon keeps running.

```json
{"running":true,"pid":29292,"url":"http://127.0.0.1:4789","home":"/home/sam/mixia/.mixia","state":"ready","mode":"direct","core_pid":29292}
```

**Stop** with `yarn daemon stop`. After the lease is released, both `stop` and a subsequent
`yarn daemon status` return the following record.

```json
{"running":false,"state":"stopped","home":"/home/sam/mixia/.mixia","pid":null,"url":null}
```

## Directory Layout

```text
$DATA_DIR/
├── config.toml              # Core runtime & model config (read by mixia-daemon / mixia-cli)
├── .cli.pid                 # Exclusive lease held by standalone mixia-cli or external core target
├── workspaces/              # Isolated project workspaces & checkpoints
├── .sandbox-mounts/         # Ephemeral Linux rslave staging mounts (created when rslave mode is active)
├── history/                 # Private agent journals
├── logs/                    # Centralized redacted JSONL logs owned by daemon (0o700)
│   ├── daemon/              # daemon.log, daemon.log.1, daemon.log.2
│   ├── kernels/             # kernels.log, kernels.log.1, kernels.log.2
│   └── workers/             # workers.log, workers.log.1, workers.log.2
└── daemon/                  # Owned exclusively by mixia-daemon (0o700)
    ├── daemon.toml          # Network, auth, heartbeat, drain & backoff settings
    ├── auth.token           # 256-bit hex bearer token (0o600)
    ├── versions.json        # Registered mixia-core / mixia-cli targets
    ├── state.json           # Active kernel & interrupted session recovery store
    ├── control.json         # Private local control credentials for the current process
    └── .daemon.pid          # Exclusive lease held by mixia-daemon (0o600)
```

## Recovery across restarts

Use `daemon.recovery.list` to inspect interrupted sessions. A successful `session.resume` starts a new task tree. The daemon records its ID and resolves the original session in one state update. Both resuming and dismissing an interruption preserve the original checkpoint and keep it off the recovery list across restarts. If the new task tree is interrupted, its own ID appears on the list. Deleting the original history also removes its resolution marker.

The daemon commits updates to `state.json` and `versions.json` in order within each file. A failed write leaves the previous snapshot visible. Background recovery write failures emit a `recovery_write_failed` daemon event. If a proxied call fails while saving recovery metadata, check `session.list` before retrying because the core operation may have completed.

## Security & Authentication

- **Loopback by default**: Binds to `127.0.0.1:4789`. Mixia daemon is designed as a local-first management service; binding to a non-loopback host is rejected at startup unless `network.allow_remote = true` is explicitly configured. If remote access is required, expose Mixia behind a reverse proxy (such as nginx) or a dedicated BFF that owns external authentication and TLS termination—exposing the daemon port directly to a public network is at the operator's own risk.
- **Mandatory bearer token**: Loaded from `MIXIA_DAEMON_TOKEN` or `$DATA_DIR/daemon/auth.token` (minimum 32 characters), verified in constant time (`SHA-256` + `timingSafeEqual`).
- **Optional native TLS**: Configure `[network.tls]` with `cert` and `key` PEM paths for HTTPS/WSS. Binding remotely without TLS logs a warning advising a TLS reverse proxy.
- **Single-use WebSocket tickets**: Browser clients obtain a 30-second single-use ticket via `POST /v1/ws-ticket` (using `Authorization: Bearer <token>`) and connect to `GET /v1/ws?ticket=<ticket>`. Non-browser WebSocket clients may pass `Authorization: Bearer <token>` directly on upgrade.

## HTTP & WebSocket Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /healthz` | None | Minimal liveness probe returning `200 {"status":"ok"}` or `503 {"status":"degraded"}` |
| `POST /v1/ws-ticket` | Bearer | Issue one short-lived, single-use WebSocket upgrade ticket `{ ticket, expires_at }` |
| `POST /v1/rpc` | Bearer | Execute JSON-RPC 2.0 single request, notification (`204`), or batch (`application/json`) |
| `GET /v1/ws` | Bearer or `?ticket=` | Persistent multi-client JSON-RPC 2.0 WebSocket with live `runtime.event` and `daemon.event` notifications |

## Daemon Control Methods (`daemon.*`)

All `mixia-core` API methods in [api.md](api.md) (including `model.list` and `model.switch`) are proxied transparently when core is `ready`. Daemon control methods remain available even when core is `starting`, `restarting`, `stopped`, or `degraded`. Internal transport methods (`rpc.hello`, `rpc.cancel`, `server.drain`) are reserved for daemon↔core communication and return `DENIED` (`-32002`) if invoked by gateway clients.

| Method | Parameters | Result |
|---|---|---|
| `daemon.status` | — | Supervisor state, active/running version, core PID, uptimes, last heartbeat, restart counts, circuit state, recoverable session count, sandbox health summary and connected WebSocket client count |
| `daemon.restart` | `[drain_timeout_ms]` | Drain, reset circuit breaker and restart the core with the latest `config.toml` |
| `daemon.drain` | `[drain_timeout_ms]` | Gracefully drain and stop core without automatic restart |
| `daemon.recovery.list` | — | Interrupted sessions discovered after crashes awaiting explicit `session.resume` |
| `daemon.recovery.dismiss` | `tid` | Keep the interruption off future recovery lists while preserving its checkpoint |
| `daemon.log.read` | `[category]`, `[level]`, `[tid]`, `[kernel_tid]`, `[source]`, `[since]`, `[limit]` | Read recent redacted JSONL log entries across `daemon`, `kernels` and `workers` |
| `daemon.sandbox.status` | — | Detailed sandbox health, active container metadata and quarantined container entries |
| `daemon.sandbox.reconcile` | — | Reconcile orphaned Mixia-managed Docker containers and stale `.sandbox-mounts/` for this home and clear resolved quarantine markers |
| `daemon.version.list` | — | Active version ID, running version ID, and registered targets |
| `daemon.version.register` | `id`, `entry`, `[command]`, `[args]`, `[label]` | Validate and register a core launch target |
| `daemon.version.remove` | `id` | Remove an inactive, non-running target (`BUSY` if active/running) |
| `daemon.version.switch` | `id`, `[drain_timeout_ms]`, `[rollback_on_failure]` | Drain, launch new target, verify health, commit `versions.json`, or automatically roll back on failure |
| `daemon.event.subscribe` *(WS only)* | `[channels]`, `[workspace_id]`, `[kernel_tid]` | Set per-connection `runtime.event` / `daemon.event` push filter |
| `daemon.event.unsubscribe` *(WS only)* | — | Pause all event push notifications on this WebSocket connection |

## Running in Docker (`mixia-runtime`)

To run `mixia-daemon` inside a persistent Linux container that manages hardened sibling sandbox containers directly over `/var/run/docker.sock` with live Linux `rslave` RO ↔ RW mount switching:

```bash
# On WSL2 or Linux hosts where / is private, mark the home mount rshared once:
sudo mkdir -p /var/lib/mixia
sudo mount --bind /var/lib/mixia /var/lib/mixia
sudo mount --make-rshared /var/lib/mixia

docker compose up -d --build
```

- [Dockerfile](../Dockerfile) initializes `$MIXIA_HOME` automatically on first boot and runs `mixia-daemon` as PID 1.
- [docker-compose.yml](../docker-compose.yml) mounts `/var/run/docker.sock` and `/var/lib/mixia:/var/lib/mixia:rshared` with `cap_add: [SYS_ADMIN]`. With default `[sandbox]` settings (`transport = "auto"`, `mount_mode = "auto"`), Docker sandboxes are always active and automatically use the direct Unix-socket transport and live `rslave` mounts (~63 ms RO ↔ RW switch; see [benchmarks](design/worker-and-container-sharing.md#sandbox-ro--rw-switching-benchmarks)).
- To reach the gateway through Docker port forwarding (`127.0.0.1:4789:4789`), set `network.host = "0.0.0.0"` and `network.allow_remote = true` inside `$MIXIA_HOME/daemon/daemon.toml` while keeping the host port bound to `127.0.0.1`. Keep `config.toml`, `auth.token` and `history/` inside `$MIXIA_HOME`; sibling sandbox containers only mount individual project workspaces.
