# Mixia Daemon (`mixia-daemon`)

`mixia-daemon` owns host lifecycle management above `mixia-cli` / `mixia-core`:

- **Home initialization (`--init`)** generates TOML from validated runtime settings and worker presets, installs editable starter files, and creates the private daemon directory. The provider key allowlist supplies empty, commented examples for `secrets.env`. Repeating initialization preserves existing files.
- **Process supervision over `mixia-rpc` stdio**: Verifies startup (`rpc.hello` + `server.heartbeat`), monitors periodic heartbeats, detects broken pipes and abrupt exits, restarts with jittered exponential backoff, and opens a circuit breaker (`degraded`) on crash loops.
- **Graceful drain & safe recovery**: Drains `mixia-cli` via `server.drain` before restart, shutdown, or version switch (escalating `SIGTERM` → `SIGKILL` on deadline). Runs pre-spawn and post-start reconcilers (stale `.cli.pid` cleanup and interrupted-session discovery) and **never replays interrupted side effects automatically**—clients inspect `daemon.recovery.list` and explicitly call `session.resume`.
- **Core version registry & atomic switching**: Manages registered `mixia-cli` targets in `versions.json` and switches versions via drain-and-swap with automatic rollback if the new target fails startup verification.
- **Daemon-managed secrets (`secrets.env`)**: Loads provider credentials from `0o600` `$DATA_DIR/daemon/secrets.env` and forwards only allowlisted provider/transport variables to `mixia-cli` (never leaking `MIXIA_DAEMON_TOKEN` and never returning secret values over RPC).
- **Authenticated multi-client HTTP + WebSocket JSON-RPC 2.0 gateway**: Supports concurrent clients with isolated request ID spaces, bearer authentication, single-use WebSocket tickets, live `runtime.event` and `daemon.event` push fan-out, subscription filtering, and slow-client eviction.

## Quick Start

Run the `daemon` script from the repository root after installing dependencies with Yarn Classic.
It builds the workspaces and launches the daemon.

```bash
DATA_DIR="$PWD/.mixia"
yarn daemon --init --path "$DATA_DIR"
yarn daemon --path "$DATA_DIR"
```

With npm, use `--` to forward the daemon flags.

```bash
DATA_DIR="$PWD/.mixia"
MIXIA_HOME="$DATA_DIR" npm run daemon -- --init
MIXIA_HOME="$DATA_DIR" npm run daemon
```

Both `yarn daemon` and `npm run daemon --` accept the following flags.

```text
[--init] [--path "$DATA_DIR"] [--host 127.0.0.1] [--port 4789] [--allow-remote] [--workspace default] [--core-entry path]
```

Startup diagnostics and the listen URL/token file path go to `stderr`. The bearer token value is never printed to `stdout` or `stderr`.

## Directory Layout

```text
$DATA_DIR/
├── config.toml              # Core runtime config (read by mixia-cli)
├── .cli.pid                 # Exclusive lease held by supervised mixia-cli
├── workspaces/              # Isolated project workspaces & checkpoints
├── history/                 # Private agent journals
└── daemon/                  # Owned exclusively by mixia-daemon (0o700)
    ├── daemon.toml          # Network, auth, heartbeat, drain & backoff settings
    ├── secrets.env          # Provider credentials (0o600, allowlisted forwarding)
    ├── auth.token           # 256-bit hex bearer token (0o600)
    ├── versions.json        # Registered mixia-core / mixia-cli targets
    ├── state.json           # Active kernel & interrupted session recovery store
    └── .daemon.pid          # Exclusive lease held by mixia-daemon (0o600)
```

## Recovery across restarts

Use `daemon.recovery.list` to inspect interrupted sessions. A successful `session.resume` starts a new task tree. The daemon records its ID and resolves the original session in one state update. Both resuming and dismissing an interruption preserve the original checkpoint and keep it off the recovery list across restarts. If the new task tree is interrupted, its own ID appears on the list. Deleting the original history also removes its resolution marker.

The daemon commits updates to `state.json` and `versions.json` in order within each file. A failed write leaves the previous snapshot visible. Background recovery write failures emit a `recovery_write_failed` daemon event. If a proxied call fails while saving recovery metadata, check `session.list` before retrying because the core operation may have completed.

## Security & Authentication

- **Loopback by default**: Binds to `127.0.0.1:4789`. Binding to any non-loopback host is rejected at startup unless `network.allow_remote = true` (or `--allow-remote`) is explicitly configured.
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

All 27 `mixia-core` API methods in [api.md](api.md) are proxied transparently when core is `ready`. Daemon control methods remain available even when core is `starting`, `restarting`, `stopped`, or `degraded`. Internal transport methods (`rpc.hello`, `rpc.cancel`, `server.drain`) are reserved for daemon↔core communication and return `DENIED` (`-32002`) if invoked by gateway clients.

| Method | Parameters | Result |
|---|---|---|
| `daemon.status` | — | Supervisor state, active/running version, core PID, uptimes, last heartbeat, restart counts, circuit state, recoverable session count, connected WebSocket client count |
| `daemon.restart` | `[drain_timeout_ms]` | Drain, reset circuit breaker, reload `secrets.env`, and restart core |
| `daemon.drain` | `[drain_timeout_ms]` | Gracefully drain and stop core without automatic restart |
| `daemon.recovery.list` | — | Interrupted sessions discovered after crashes awaiting explicit `session.resume` |
| `daemon.recovery.dismiss` | `tid` | Keep the interruption off future recovery lists while preserving its checkpoint |
| `daemon.versions.list` | — | Active version ID, running version ID, and registered targets |
| `daemon.versions.register` | `id`, `entry`, `[command]`, `[args]`, `[label]` | Validate and register a `mixia-cli` launch target |
| `daemon.versions.remove` | `id` | Remove an inactive, non-running target (`BUSY` if active/running) |
| `daemon.versions.switch` | `id`, `[drain_timeout_ms]`, `[rollback_on_failure]` | Drain, launch new target, verify health, commit `versions.json`, or automatically roll back on failure |
| `daemon.secrets.list` | — | Sorted configured provider secret key names and file path (never returns values) |
| `daemon.secrets.reload` | `[restart]` | Reload `secrets.env` from disk and optionally drain-and-restart core |
| `daemon.subscribe` *(WS only)* | `[channels]`, `[workspace_id]`, `[kernel_tid]` | Set per-connection `runtime.event` / `daemon.event` push filter |
| `daemon.unsubscribe` *(WS only)* | — | Pause all event push notifications on this WebSocket connection |
