<div align="center">

# Mixia

An autonomous AI agent with isolated workspaces, fine-grained permissions, and Docker sandboxes.

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-10%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**English** · [简体中文](README.zh-CN.md)

[Why Mixia](#why-mixia) · [Quick Start](#quick-start) · [How to Use](#how-to-use) · [How Mixia Works](#how-mixia-works) · [Documentation](#documentation) · [Development](#development)

</div>

## Why Mixia?

Mixia is a multi-agent AI assistant designed for real project work—planning complex tasks, delegating to specialized workers, reviewing results, and running code safely without giving the model unchecked access to your machine.

- **Plan, delegate, and review**: A user-facing **Kernel** agent breaks down objectives, delegates subtasks to specialized **Worker** agents, inspects deliverables, and requests revisions on the same task without losing context.
- **Safety enforced in code, not prompts**: Every file edit, command, and permission escalation is checked before execution, with atomic write locks and interactive user approval when higher authority is needed.
- **Isolated workspaces & Docker sandboxes**: Projects stay separated in dedicated workspaces (with fork/merge support and shared `WORKSPACE.md` notes). Workers can run Bash, Python, and Node.js inside hardened Docker containers with read-only defaults and explicit writable scopes.
- **Headless by design**: Connect any web UI, desktop app, or terminal client over HTTP, WebSocket, or stdio using JSON-RPC 2.0.

## Quick Start

Run Mixia in Docker with direct Docker socket access and Linux `rslave` sandbox mounts (~63 ms RO ↔ RW scope switching):

```bash
# On WSL2 or Linux hosts where / is private, mark the home mount rshared once:
sudo mkdir -p /var/lib/mixia
sudo mount --bind /var/lib/mixia /var/lib/mixia
sudo mount --make-rshared /var/lib/mixia

docker compose up -d --build
```

On first boot, Mixia initializes `/var/lib/mixia` automatically while preserving any existing edits. Docker sandboxes are always active. To expose the gateway through Docker's `127.0.0.1:4789:4789` port mapping, edit `/var/lib/mixia/daemon/daemon.toml` (set `network.host = "0.0.0.0"` and `network.allow_remote = true`), then run `docker compose restart`.

Check that the gateway is healthy:

```bash
BASE_URL="http://127.0.0.1:4789"
curl -fsS "$BASE_URL/healthz"
# -> {"status":"ok"}
```

See [Running in Docker](docs/daemon.md#running-in-docker-mixia-runtime) for full container details and [daemon commands](docs/daemon.md#manage-a-local-daemon).

## How to Use

### 1. Connect your model provider

Edit `/var/lib/mixia/config.toml` to set your default `model`, `[provider]` adapter (`openai-responses` or `openai-completions`), `api_key`, and optional `[models.<id>]` profiles (with per-model `context_window` and `reasoning_effort`), then restart:

```bash
docker compose restart
```

You can inspect configured profiles with `model.list` and switch models or thinking effort live during a running task with `model.switch` (automatically compacting context to fit the target model's window before switching). See [Model provider & multi-model configuration](docs/configuration.md#model-provider).

### 2. Talk to Mixia over JSON-RPC 2.0

All requests authenticate with the generated bearer token in `/var/lib/mixia/daemon/auth.token`. For example, list your agent's workspaces:

```bash
printf 'Authorization: Bearer %s\n' "$(</var/lib/mixia/daemon/auth.token)" |
  curl -fsS "$BASE_URL/v1/rpc" -H @- -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"workspace.list"}'
# -> {"jsonrpc":"2.0","result":["default"],"id":1}
```

Follow the [JSON-RPC walkthrough](docs/api.md#example-exchange) to start a task with `kernel.start`, approve or deny permission requests, and collect results via `task.wait` or WebSocket events.

### 3. Manage the agent container

Edit `/var/lib/mixia/daemon/daemon.toml` to change listener settings, logging, or `[sandbox]` policies.

| Command | Behavior |
|---|---|
| `docker compose ps` | Inspect container status and port bindings |
| `docker compose restart` | Reload configuration and restart cleanly |
| `docker compose logs -f` | Follow container startup diagnostics |
| `docker compose down` | Gracefully drain active tasks and stop the container |

### 4. Standalone stdio mode

For local testing or scripting over stdin/stdout (see the [website project walkthrough](docs/clients.md#example-project)), stop the container and launch `mixia-cli` directly:

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

## How Mixia Works

- **Kernel & Worker agents**: You talk only to the **Kernel**. It plans the work, maintains shared `WORKSPACE.md` notes, and spawns **Workers** with only the abilities and context each subtask needs. Every agent keeps its own private conversation history.
- **Process pool & daemon**: `mixia-daemon` serves the authenticated HTTP/WebSocket gateway, recovers interrupted sessions without replaying side effects, and runs each active Kernel and pooled Worker in its own isolated Node.js process.
- **Workspaces, locks & Docker sandboxes**: Files live in isolated project workspaces connected by default to the shared `global` workspace (mounted read-only at `/global` inside sandboxes). Writes require exclusive path locks, protected files (`WORKSPACE.md`, `workspace-config.toml`) cannot be overwritten by workers, and `mixia-sandbox` containers run Bash, Python, and Node.js unprivileged (`--read-only`, `--cap-drop=ALL`, `--network=none` by default) with explicit writable `lock_scopes`. Any permanently installed packages belong in the local or `global` workspace, never inside ephemeral containers.

Keep `$DATA_DIR` private—session histories are stored in plaintext, and Mixia enforces boundaries on operations routed through the agent.

## Documentation

| Topic | Guides |
|---|---|
| Setup | [Daemon & Docker](docs/daemon.md) · [Models, workers, skills & sandbox](docs/configuration.md) |
| Clients | [JSON-RPC API](docs/api.md) · [stdio & embedding examples](docs/clients.md) |
| Internals | [Agents, tasks & syscalls](docs/design/agents.md) · [Permissions, locks & workspaces](docs/design/access.md) · [Scheduling](docs/design/runtime.md) · [Context & recall](docs/design/compression.md) · [Worker pool & Docker sandbox](docs/design/worker-and-container-sharing.md) |
| Project | [Packages & roadmap](docs/plan.md) · [Contributing](AGENTS.md) |

## Development

Mixia is organized into 10 strict TypeScript Yarn Classic workspaces (`packages/core/*`, `packages/packs/*`, `packages/providers/*`, `packages/apps/*`).

| Layer | Packages | Purpose |
|---|---|---|
| Core | `mixia-core`, `mixia-config`, `mixia-history`, `mixia-rpc` | Agent orchestration, syscalls, permissions, TOML settings, history storage, and JSON-RPC framing |
| Packs | `mixia-fs`, `mixia-share`, `mixia-sandbox` | Workspace files & locks, asset verification, cross-workspace transfers, and hardened Docker Bash/Python/Node.js sandboxes |
| Providers | `mixia-openai` | OpenAI Responses (`openai-responses`) and Completions (`openai-completions`) adapters with reasoning effort |
| Apps | `mixia-daemon`, `mixia-cli` | Background agent daemon (HTTP/WS gateway + process pool) and standalone stdio CLI |

### Common scripts

| Command | Description |
|---|---|
| `yarn build` | Compile all 10 workspaces (`tsc -b`) |
| `yarn typecheck` | Run strict TypeScript type checking (`tsc -b --pretty false`) |
| `yarn format` | Auto-fix lint issues (`eslint . --fix --max-warnings 0`) and format with Prettier |
| `yarn lint` | Run ESLint with zero warnings allowed |
| `yarn format:check` | Verify Prettier formatting |
| `yarn test` | Build all workspaces and run the full `node --test` suite |

See [AGENTS.md](AGENTS.md) and [eslint.config.mjs](eslint.config.mjs) for coding conventions (functional factories, flat control flow, ≤300-line files, documentation comments, and Commitizen commit validation).

## License

[MIT](LICENSE)
