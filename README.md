<div align="center">

# Mixia

A headless Node.js runtime for coordinating AI agents through system calls.

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-10%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

[Why Mixia](#why-mixia) · [Quick Start](#quick-start) · [How to Use](#how-to-use) · [Architecture](#architecture) · [Documentation](#documentation) · [Development](#development)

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
{"running":true,"state":"ready","mode":"direct","pid":10272,"core_pid":10272,"url":"http://127.0.0.1:4789"}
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
| `yarn daemon logs` | Recent redacted JSONL logs from `$DATA_DIR/logs/{daemon,kernels,workers}/` (supports `--category`, `--level`, `--limit`) |

These commands use `--path`, then `MIXIA_HOME`, then the last home launched from this directory.

### Example project

To [build a website over stdio](docs/clients.md#example-project), stop the daemon and start the CLI with the same `config.toml`.

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

The CLI waits for one JSON-RPC request per line. It prints no prompt.

## Architecture

Clients connect to `mixia-daemon` over HTTP or WebSocket, or directly to `mixia-cli` over stdio. Both use JSON-RPC 2.0 and host `mixia-core` directly.

- **Daemon** authenticates clients, hosts `mixia-core` directly, tracks interrupted sessions and manages dedicated kernel processes and reusable pooled worker processes.
- **Kernel & worker processes** run their own agent loops and manage their own conversation state. Idle worker processes stay warm and have their context and ability permissions replaced when assigned a new task.
- **Core, packs and providers** enforce permissions, locks and workspaces, supply file, transfer and optional Docker sandbox execution (`mixia-sandbox` for Bash, Python and Node.js), and route model inference. Worker slots own isolated containers with explicit writable `lock_scopes` (protecting `WORKSPACE.md` and `workspace-config.toml`), while kernels receive strictly read-only workspace sandboxes with writable container `tmpfs`.

Keep the data directory private. Session history is stored in plaintext. Mixia enforces permissions on operations routed through the runtime. Other host processes can still access files directly.

## Documentation

| Topic | Guides |
|---|---|
| Setup | [Daemon](docs/daemon.md) · [Models, workers and skills](docs/configuration.md) |
| Clients | [JSON-RPC API](docs/api.md) · [stdio walkthrough](docs/clients.md) · [Embedding in Node.js](docs/clients.md#embedding-mixia) |
| Internals | [Tasks and syscalls](docs/design/agents.md) · [Permissions and files](docs/design/access.md) · [Scheduling](docs/design/runtime.md) · [Context and recall](docs/design/compression.md) |
| Project | [Packages and roadmap](docs/plan.md) · [Contributing](AGENTS.md) |

## Development

### Prerequisites and setup

Development uses **Node.js 22.18+** and **Yarn Classic 1.22.x** with strict TypeScript project references across all 10 workspaces.

```bash
yarn install --frozen-lockfile
yarn build
```

### Workspace layout

| Layer | Packages | Purpose |
|---|---|---|
| Core | `packages/core/mixia-core`, `mixia-config`, `mixia-history`, `mixia-rpc` | Runtime orchestration, process-owned kernel/worker loops, TOML configuration, history streams and JSON-RPC 2.0 transport |
| Packs | `packages/packs/mixia-fs`, `mixia-share`, `mixia-sandbox` | Trusted filesystem, locking, asset verification, cross-workspace transfers and isolated Docker Bash/Python/Node.js sandbox execution |
| Providers | `packages/providers/mixia-openai` | OpenAI Responses and Chat Completions model adapters |
| Apps | `packages/apps/mixia-daemon`, `mixia-cli` | Direct daemon host with HTTP/WebSocket gateway, separate `kernel.ts`/`worker.ts` entries and standalone stdio CLI |
| Tests & tooling | `tests/`, `tooling/eslint/` | `node:test` integration/unit suites, process fixtures and custom ESLint documentation rule |

### Scripts

| Command | Description |
|---|---|
| `yarn build` | Compile all 10 workspaces in dependency order (`tsc -b`) |
| `yarn typecheck` | Run strict TypeScript project-reference type checking (`tsc -b --pretty false`) |
| `yarn format` | Auto-fix lint issues (`eslint . --fix --max-warnings 0`) and format with Prettier |
| `yarn lint` | Run ESLint across all `.ts`, `.js` and `.mjs` files with zero warnings allowed |
| `yarn format:check` | Verify Prettier formatting without modifying files |
| `yarn test` | Build all workspaces and run the full `node --test` suite |
| `yarn daemon <cmd>` | Build and run the daemon CLI (`init`, `run`, `status`, `restart`, `stop`, `logs`) |
| `yarn start` | Build and launch the standalone stdio JSON-RPC server (`mixia-cli`) |

To run a single test file after compiling changes:

```bash
yarn build
node --test tests/worker-pool.test.mjs
```

### Coding conventions and verification workflow

Mixia enforces strict architectural and static-analysis rules through [eslint.config.mjs](eslint.config.mjs) and [AGENTS.md](AGENTS.md):

- **Functional modules**: Implement features with functions, composition and typed factories (classes and inheritance are disallowed).
- **Flat control flow**: Avoid nesting loops or conditionals inside one another; use guard clauses, early returns and named helpers, always with braces.
- **Small, documented files**: Keep files at or below 300 lines, document every function and export on the preceding line, and add JSDoc to important interfaces and contracts. Inline ESLint suppression comments are disabled.
- **Runtime boundaries**: Keep `mixia-core` independent of providers, packs and interfaces, and enforce permissions, task ownership, path isolation and cancellation in runtime code rather than prompts.

Recommended workflow for making changes:

1. Run `yarn typecheck` after each implementation step.
2. Add or update focused tests under `tests/` covering new behavior and failure cases.
3. Run formatting, static analysis and the full test suite before committing:

```bash
yarn format
yarn lint
yarn format:check
yarn test
```

4. Keep `README.md` and `README.zh-CN.md` synchronized when architecture, commands, packages or configuration change, and validate commit messages with Commitizen (`cz check --message "<message>"`).

## License

[MIT](LICENSE)
