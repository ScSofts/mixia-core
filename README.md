<div align="center">

# Mixia

A headless Node.js runtime for coordinating AI agents through system calls.

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-9%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

[Why Mixia](#why-mixia) · [Quick Start](#quick-start) · [How to Use](#how-to-use) · [Architecture](#architecture) · [Documentation](#documentation)

</div>

## Why Mixia?

A kernel agent delegates tasks to workers and reviews their results. For example, one worker can edit a website while another reviews it with read-only access.

- Mixia checks permissions on every tool call and locks files during writes.
- Workers share project files while keeping their conversations private.
- The kernel can request revisions on the same task without losing its history.

## Quick Start

Run these commands in Bash from the repository root with **Node.js 22.18+** and **Yarn Classic 1.22.x**. You can check the daemon without a model API key.

```bash
yarn install --frozen-lockfile
yarn build
DATA_DIR="$PWD/.mixia"
yarn daemon init --path "$DATA_DIR"
yarn daemon run --path "$DATA_DIR" --detach
yarn daemon status
```

Initialization creates missing files and preserves your edits. When the daemon is ready, both `run --detach` and `status` print a JSON record like this (shortened).

```json
{"running":true,"state":"ready","pid":10272,"core_pid":14428,"url":"http://127.0.0.1:4789"}
```

Use the `url` from your own status output to check the gateway.

```bash
BASE_URL="http://127.0.0.1:4789"
curl -fsS "$BASE_URL/healthz"
```

A healthy gateway returns `{"status":"ok"}`.

Omit `--detach` to run in the foreground. With npm, use `MIXIA_HOME="$DATA_DIR" npm run daemon -- run --detach`. See [all commands and expected output](docs/daemon.md#manage-a-local-daemon).

## How to Use

### List workspaces

Send an authenticated JSON-RPC request to the running daemon. This example passes the generated token to curl through stdin.

```bash
printf 'Authorization: Bearer %s\n' "$(<"$DATA_DIR/daemon/auth.token")" |
  curl -fsS "$BASE_URL/v1/rpc" -H @- -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"workspace.list"}'
```

A new home starts with one project workspace.

```json
{"jsonrpc":"2.0","result":["default"],"id":1}
```

### Run a model task

1. Edit `$DATA_DIR/config.toml`. Set the top-level `model`, then choose an [adapter](docs/configuration.md#model-provider) and add its `api_key` under `[provider]`.
2. Run `yarn daemon restart` and reconnect using the returned URL.
3. Follow the [JSON-RPC example](docs/api.md#example-exchange) to start a kernel, handle permission requests and wait for the result.

### Manage the daemon

Edit `$DATA_DIR/daemon/daemon.toml` to change the host, port or workspace.

| Command | Expected result |
|---|---|
| `yarn daemon status` | JSON with the current state, listener URL and process IDs |
| `yarn daemon restart` | Reloaded configuration and new daemon and core PIDs |
| `yarn daemon stop` | Graceful shutdown with `"running":false` and `"state":"stopped"` |

These commands use `--path`, then `MIXIA_HOME`, then the last home launched from this directory.

### Example project

To [build a website over stdio](docs/clients.md#example-project), stop the daemon and start the CLI with the same `config.toml`.

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

The CLI waits for one JSON-RPC request per line. It prints no prompt.

## Architecture

Clients connect to `mixia-daemon` over HTTP or WebSocket, or directly to `mixia-cli` over stdio. Both use JSON-RPC 2.0.

- **Daemon** authenticates clients, supervises the core process and tracks interrupted sessions.
- **Core** schedules tasks, enforces permissions, manages workspaces and keeps private task histories.
- **Packs and providers** supply file operations, cross-workspace transfers and model access.

Keep the data directory private. Session history is stored in plaintext. Mixia enforces permissions on operations routed through the runtime. Other host processes can still access files directly.

## Documentation

| Topic | Guides |
|---|---|
| Setup | [Daemon](docs/daemon.md) · [Models, workers and skills](docs/configuration.md) |
| Clients | [JSON-RPC API](docs/api.md) · [stdio walkthrough](docs/clients.md) · [Embedding in Node.js](docs/clients.md#embedding-mixia) |
| Internals | [Tasks and syscalls](docs/design/agents.md) · [Permissions and files](docs/design/access.md) · [Scheduling](docs/design/runtime.md) · [Context and recall](docs/design/compression.md) |
| Project | [Packages and roadmap](docs/plan.md) · [Contributing](AGENTS.md) |

## Development

```bash
yarn typecheck
yarn format
yarn lint
yarn format:check
yarn test
```

## License

[MIT](LICENSE)
