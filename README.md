<div align="center">

# Mixia

### An OS-Inspired, Syscall-Based Headless Runtime for Autonomous AI Agents

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-9%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Runtime-enforced security. Hierarchical delegation. Isolated workspaces. Private bounded recall.**

**English** · [简体中文](README.zh-CN.md)

[Why Mixia](#why-mixia) · [Features](#core-features) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Embedding](#embedding-mixia) · [Documentation](#documentation)

</div>

---

**Mixia** is a headless, local-first multi-agent runtime designed like an operating system kernel. Instead of relying on fragile prompt instructions to keep autonomous agents in line, Mixia coordinates trees of specialized agents through a minimal set of **syscalls**, **capability-based ability packs**, **isolated workspaces with three-way merges**, **explicit file locks**, and an **event-driven asynchronous scheduler**.

Users and client applications talk to **kernel agents** over a standard **JSON-RPC 2.0** (JSON Lines over stdio) interface—never directly to workers. Kernels plan, spawn recursive worker trees, delegate least-privilege abilities, review structured deliverables, request in-place revisions, and maintain shared workspace knowledge while the runtime enforces every boundary in code.

---

## Why Mixia?

Most multi-agent frameworks treat orchestration, permissions, and context sharing as prompt-engineering conventions. Mixia moves those guarantees into a strict, deterministic runtime.

| Concern | Typical Prompt-Driven Agent Loops | Mixia Runtime |
|---|---|---|
| **Security & boundaries** | Enforced via system prompts that models can ignore or be injected around | **Enforced in runtime code**: task ownership, ability checks, path/link isolation, and cancellation are verified before every tool execution |
| **Privilege model** | Flat global tool access shared across all agents | **Capability-based least privilege**: hierarchical grants expand to explicit leaves at grant time, escalate upward on demand, and revoke recursively across subtrees |
| **Agent privacy** | Shared global chat logs leak instructions and secrets between agents | **Strict conversation isolation**: every agent owns a private journal and ordered mailbox; public APIs, reports, and events never expose prompts, tool inputs, or raw errors |
| **Delegation & review** | Fire-and-forget sub-calls that lose state on retry | **Stateful task trees**: recursive `spawn`/`wait`/`send`/`kill` syscalls, structured deliverables, and in-place revisions that resume the same UUIDv7 `tid` |
| **Concurrent file access** | Unchecked overwrites and silent corruption across parallel agents | **Gitless workspaces & concurrency control**: isolated workspaces, snapshots/forks, three-way merges, optimistic SHA-256 revisions, exclusive write locks, and mutex-protected `WORKSPACE.md` |
| **Long-running context** | Rolling LLM summaries that drift, drop details, and burn tokens | **Deterministic compaction & exact recall**: private append-only JSON Lines journals let agents page and search exact earlier evidence while rechecking revoked permissions |
| **Vendor & UI lock-in** | Coupled to one LLM SDK or a built-in terminal UI | **Headless & modular**: provider-, pack-, and UI-independent core with Zod 4 contracts and a standard JSON-RPC 2.0 stdio protocol |

---

## Core Features

### 1. OS-Style Syscalls & Hierarchical Task Trees
- **Kernel & worker separation**: Users interact exclusively with **kernels**, which plan work, coordinate multiple specialized workers, maintain `WORKSPACE.md`, and surface user-level permission requests. Workers execute scoped assignments and may recursively delegate subtasks, but cannot contact the user directly or alter unrelated task trees.
- **Minimal orchestration primitives**: Agents coordinate through stable syscalls—`spawn`, `wait` (`all` / `any`), `send`, `kill`, `call`, `call-batch`, `batch`, `review`, `submit`, `ability-*`, `context-*`, `view-*`, `knowledge-*`, and kernel-only `todos`.
- **Structured deliverables & in-place revisions**: Workers submit typed deliverables (`summary`, `artifacts`, `verification`, `remaining_issues`). Parents inspect results, accept them, or send concrete revision instructions that resume the exact same task (`tid`) with its prior history intact.
- **Non-blocking event-driven scheduling**: Waiting for children, locks, or permission approvals releases inference capacity immediately. Configured depth, concurrency, per-model, active-task, round, token, and cost limits cascade across task trees.

### 2. Capability-Based Ability Packs & Runtime Authorization
- **Hierarchical permission trees**: Abilities are organized in packs (e.g., `fs.read.workspace`, `fs.write.global`, `share.copy.global.workspace`, `config.global.update`). Broad grants resolve to registered leaf abilities at grant time so newly registered tools never silently widen authority.
- **Upward permission escalation**: When a worker calls `ability-require`, the runtime routes the request to the nearest ancestor holding the required grants—or to the user through the kernel if no ancestor holds them. Approvals flow strictly down the requesting path without expanding sibling access.
- **Immediate recursive revocation**: Revoking a grant immediately updates model-visible tool schemas, invalidates dependent descendant grants, blocks queued calls, and interrupts active cancellable operations.
- **Zod 4 contract boundary**: Every extension tool declares a strict Zod schema (`z.strictObject(...)`). The runtime generates model-facing JSON Schema, validates arguments before authorization, and verifies required abilities dynamically against each call's arguments.

Use `call` with `{name, args}` to invoke a granted ability tool. Use `call-batch` with `{calls: [{name, args}, ...]}` to run up to 20 in order in one inference. Each step checks current permissions.

### 3. Workspaces, Forks, Three-Way Merges & File Locks
- **Isolated workspaces + singleton `global` storage**: Regular workspaces isolate project files and shared `WORKSPACE.md` knowledge while multiple kernels in the same workspace share files safely with independent private task trees. A persistent `global` workspace stores reusable templates, assets, and libraries subject to explicit grants.
- **Gitless snapshots & three-way merges**: Only users can manage workspaces through the runtime API. They can call `workspace.fork` (copying files and `WORKSPACE.md` without active tasks, locks, or grants) and `workspace.merge` to merge related workspaces using common-ancestor three-way comparison that surfaces conflicting edits and directory conflicts for review.
- **Protected `WORKSPACE.md` updates**: Only kernels may update `WORKSPACE.md`, enforced via a runtime mutex and optimistic SHA-256 revision checks so no kernel holds a lock during model inference.
- **Full-file views, paged reads and `batch` execution**: `[context.view]` limits (default 8,192 UTF-8 bytes or 300 lines) cap only what enters model context, not the underlying view scope. `fs.read` and `knowledge-read` return a bounded initial page (with optional `offset` paging) while binding `call_id` to the entire file version. `view-read` uses positional reads and chunked line seeks, while `view-search` and `view-match` stream directly from disk across the whole file—rechecking permissions and file version consistency on every access and returning `CONFLICT` if the file changed. Complete reads include SHA-256 revisions, partial reads reuse cached digests (or set `include_revision: true` before editing / `include_revision: false` on `fs.stat`), and `batch` lets an agent execute multiple syscalls in one tool call (e.g., reading the first and last line of a file view together).
- **Mandatory write locks** cover edits, transfers, recovery and merges. Each operation reserves all write paths together or returns `LOCKED`. Reads remain concurrent. Use `fs.lock` across calls. Cancellation waits for active work before releasing task locks.

### 4. Bounded Context Compaction, Private Recall & Checkpoints
- **Structured immutable message journals**: Powered by `mixia-history`, each agent records typed content blocks (text, tool calls, grouped tool results, references) in private append-only JSON Lines streams with chronological forward/backward paging and literal search.
- **Deterministic compaction with exact recall**: When context approaches the configured budget, Mixia preserves pinned instructions, assignments, and recent complete exchanges while compacting older work into bounded extracts with source references. Agents can retrieve exact historical evidence on demand via `context-list`, `context-search`, and `context-read`—scoped strictly to their own task and rechecked against current permissions.
- **Plaintext session checkpoints & clean deletion**: Clients can list saved sessions (`session.list`), resume a kernel in its workspace with prior kernel history (`session.resume`—without replaying in-flight calls or restoring old privileges), or permanently delete inactive session histories (`history.delete`).

### 5. Headless JSON-RPC 2.0 Local API
- **Standard JSON-RPC 2.0 over JSON Lines**: One UTF-8 JSON message per line on stdin/stdout with strict Zod validation, 27 methods, standard JSON-RPC 2.0 error codes (`-32700`..`-32603`) plus Mixia server codes (`-32000`..`-32010`), silent notifications, and batch arrays.
- **Real-time observability & liveness**: Unsolicited operational events stream as `runtime.event` JSON-RPC 2.0 notifications (`task_*`, `ability_*`, `tool_*`, `lock_*`, `workspace_*`). Pending `task.wait` calls never block concurrent `server.heartbeat`, `permission.decide`, `task.cancel`, or inspection requests.
- **Client owns presentation**: Mixia opens no network sockets and writes zero banners or prompts to stdout, making it straightforward to wrap in a terminal UI, desktop app, IDE extension, or automation harness.

### 6. Multi-Model, Preset & Skill Extensibility
- **Built-in & configurable worker presets**: Supplies only **`common`** and **`config-global`** by default—keeping the base installation minimal and unopinionated. Define any custom specialized workers and reusable `SKILL.md` modules in `$DATA_DIR/workers/` and `$DATA_DIR/skills/` with per-worker models, generation parameters, and compatible ability filters.
- **Pluggable model adapters**: Includes OpenAI Responses API (`openAI`) and OpenAI-compatible Chat Completions (`chatCompletions`) adapters, plus a clean `Model` / `Executor` contract for custom providers or deterministic scripted testing.

---

## Architecture

```text
Clients (CLI, Web UI, IDE, Scripts)
                    |
    HTTP + WebSocket JSON-RPC 2.0 (Bearer Auth / WS Tickets)
                    |
          mixia-daemon (packages/apps/mixia-daemon)
          |-- Home initialization (--init), secrets.env & auth.token
          |-- Core version registry & drain-and-swap switcher with rollback
          |-- Heartbeat monitor, backoff, circuit breaker & reconcilers
          +-- Multi-client event hub & interrupted-session recovery store
                    |
          Bidirectional JSON-RPC 2.0 over stdio (mixia-rpc)
                    |
          mixia-cli / mixia-core (Node.js)
          |-- Dedicated kernel processes and a shared worker process pool
          |-- Scheduler, syscalls, abilities and private history
          |-- Trusted tools and private agent IPC
          +-- Workspace manager and shared write locks
              |-- Project A (files and WORKSPACE.md)
              |-- Project B (files and WORKSPACE.md)
              +-- Global assets and templates
```

### Ecosystem: `mixia-core` & `mixia-daemon`

Mixia separates the headless agent kernel from host lifecycle and network-facing process supervision:

- **`mixia-core` / `mixia-cli`** coordinates the local JSON-RPC 2.0 stdio server (`mixia-rpc`). Each kernel and each occupied worker slot runs model decisions in its own Node.js child process. Core owns private history, scheduling, authority, trusted tools and workspace locks. A child crash triggers cleanup of the affected subtree. Embedded callbacks run in the host by default.
- **`mixia-daemon`** owns home initialization (`--init`), daemon-managed provider secrets (`secrets.env`), bearer authentication and single-use WebSocket tickets, `mixia-core` version registry and atomic drain-and-swap switching, stdio process supervision, heartbeat monitoring, reconcilers, interrupted-session recovery (without replaying side effects), and the multi-client HTTP + WebSocket JSON-RPC 2.0 gateway.

### Monorepo Packages

Mixia is organized into nine TypeScript Yarn Classic workspaces grouped by architectural layer (`packages/core/*`, `packages/packs/*`, `packages/providers/*`, `packages/apps/*`) with strict project references and zero circular dependencies:

| Layer | Package | Responsibility |
|---|---|---|
| Core | [`mixia-history`](packages/core/mixia-history) | Generic typed append-only JSON Lines streams, sequence indexing, bidirectional cursor pagination, and literal search |
| Core | [`mixia-rpc`](packages/core/mixia-rpc) | Bidirectional JSON-RPC 2.0 JSON Lines transport: bounded framing, `rpc.hello` capability negotiation, deadlines, `rpc.cancel`, drain, and backpressure |
| Core | [`mixia-core`](packages/core/mixia-core) | Provider- and UI-independent runtime: contracts, Zod 4 schemas, task registry, scheduler, syscalls, authorization, workspaces, locks, compaction, and recall |
| Core | [`mixia-config`](packages/core/mixia-config) | Runtime TOML decoding/validation, worker/skill loading, and the authorized `config.global` pack |
| Packs | [`mixia-fs`](packages/packs/mixia-fs) | Bounded UTF-8 filesystem tools (`fs.*`), lock tools, recoverable recycling, and SHA-256 `verify.asset` pack |
| Packs | [`mixia-share`](packages/packs/mixia-share) | Directional cross-workspace native file transfers (`share.copy`, `share.move`) preserving binary payloads |
| Providers | [`mixia-openai`](packages/providers/mixia-openai) | OpenAI Responses API and OpenAI-compatible Chat Completions provider adapters with structured message translation and usage reporting |
| Apps | [`mixia-cli`](packages/apps/mixia-cli) | Lean headless JSON-RPC 2.0 core stdio server over `mixia-rpc`, `.cli.pid` lease, graceful `server.drain`, and 27+ API methods |
| Apps | [`mixia-daemon`](packages/apps/mixia-daemon) | Host lifecycle manager: `--init` home scaffolding, `secrets.env`, bearer auth, core version registry/switcher, process supervision, crash recovery, and HTTP + WebSocket gateway |

---

## Quick Start

### Prerequisites

- **Node.js** `>= 22.18`
- **Yarn Classic** (`1.22.x`)

### 1. Install and Build

```bash
yarn install --frozen-lockfile
yarn build
```

### 2. Initialize a Private Mixia Home

Initialize `$DATA_DIR` once via `mixia-daemon --init` to install the default `config.toml`, `SOUL.md`, `memory.md`, worker templates, starter skill, `global` workspace, and `$DATA_DIR/daemon/` (`daemon.toml`, `secrets.env`, `auth.token`, `versions.json`). Existing files are preserved if re-run.

```powershell
$DATA_DIR = Join-Path $PWD ".mixia"
node packages/apps/mixia-daemon/bin.js --init --path $DATA_DIR
```

> With workspace bins linked on `PATH`, you can run `mixia-daemon --init --path $DATA_DIR`, `mixia-daemon --path $DATA_DIR`, or run the headless stdio server directly via `mixia --path $DATA_DIR website`.

The daemon remembers dismissed and successfully resumed interruptions across restarts. The original checkpoint remains available. See [session recovery](docs/daemon.md#recovery-across-restarts).

### 3. Configure a Model Provider and Start the Daemon (or Core CLI)

Store provider keys in `$DATA_DIR/daemon/secrets.env` (e.g., `OPENAI_API_KEY=...` or `MIXIA_CHAT_ENDPOINT=...` / `MIXIA_CHAT_KEY=...`) and start `mixia-daemon`:

```powershell
node packages/apps/mixia-daemon/bin.js --path $DATA_DIR
```

Or run the headless stdio core server directly without the daemon:

**OpenAI Responses API:**

```powershell
$env:OPENAI_API_KEY = "<your-api-key>"
node packages/apps/mixia-cli/bin.js --path $DATA_DIR website
```

**OpenAI-compatible Chat Completions endpoint:**

```powershell
$env:MIXIA_CHAT_ENDPOINT = "https://your-provider.example/v1/chat/completions"
$env:MIXIA_MODEL = "your-model-name"
$env:MIXIA_CHAT_KEY = "<optional-api-key>"
node packages/apps/mixia-cli/bin.js --path $DATA_DIR website
```

Optional pricing variables `MIXIA_INPUT_PRICE` and `MIXIA_OUTPUT_PRICE` (currency units per million tokens) enable runtime cost tracking and budget enforcement. The OpenAI key is never forwarded to `MIXIA_CHAT_ENDPOINT`. See [docs/configuration.md](docs/configuration.md) and [docs/daemon.md](docs/daemon.md) for all TOML settings, secrets handling, worker presets, and gateway endpoints.

### 4. Verify Connection with `server.heartbeat`

You can test the server without configuring an API key by sending one JSON-RPC 2.0 request line on stdin:

```json
{"jsonrpc":"2.0","id":1,"method":"server.heartbeat"}
```

The server replies immediately on stdout:

```json
{"jsonrpc":"2.0","result":{"status":"ok","time":1797321600000,"uptime_ms":42,"active_tasks":0,"pending_permissions":0},"id":1}
```

Keep stdin open while tasks run—closing stdin cancels active kernels and drains pending replies cleanly before exit.

### Example project

Place a reusable asset such as `logo.svg` in `.mixia/workspaces/global`, then start a multi-worker kernel over stdin:

```json
{"jsonrpc":"2.0","id":2,"method":"kernel.start","params":{"workspace_id":"website","prompt":"Build a responsive landing page using logo.svg from global storage. Delegate design and implementation separately. Request share.copy.global.workspace for the transfer. Inspect the result, request any corrections, and update WORKSPACE.md."}}
```

Monitor unsolicited `runtime.event` notifications on stdout, check liveness with `server.heartbeat`, inspect user approvals with `permission.list`, answer them with `permission.decide`, and retrieve structured deliverables and token/cost totals with `task.report`. Generated project files live under `.mixia/workspaces/website`.

---

## Embedding Mixia

`mixia-core` can be embedded directly into any Node.js or TypeScript application without spawning the CLI. Inject your chosen provider adapters, ability packs, worker presets, skills, or a scripted `executor` through core contracts:

```ts
import { createRuntime } from 'mixia-core'
import { filesystem, verification } from 'mixia-fs'
import { sharing } from 'mixia-share'
import { openAI } from 'mixia-openai'

const model = 'gpt-4.1-mini'
const runtime = await createRuntime({
    directory: '.mixia/workspaces',
    model,
    models: { [model]: openAI() },
    limits: { depth: 4, concurrency: 3, rounds: 40, tokens: 100_000 },
})

runtime.catalog.register(filesystem(runtime.storage))
runtime.catalog.register(verification(runtime.storage))
runtime.catalog.register(sharing(runtime.storage))

if (!runtime.storage.list().includes('demo')) {
    await runtime.storage.create('demo')
}

const tid = await runtime.start(
    'demo',
    'Summarize the project files and record key findings in WORKSPACE.md.',
    ['fs.list.workspace', 'fs.read.workspace'],
)

const result = await runtime.wait(tid)
console.log(result)
```

- **Observe live events**: Iterate `runtime.stream(signal)` before starting work to consume operational `RuntimeEvent` records.
- **Interactive approvals**: On `ability_requested` events targeting `user`, inspect `runtime.requests()` and resolve them via `runtime.decide(requestId, approved)`.
- **Custom ability packs**: Register packs with Zod 4 `z.strictObject(...)` argument schemas so the runtime automatically derives model-facing JSON Schema and validates arguments before checking grants.
- **Deterministic testing**: Supply an `executor` callback in place of a live model to script inference turns, tool calls, permission requests, and deliverable reviews with zero network calls.

---

## Security & Runtime Boundaries

Mixia is engineered for explicit, auditable trust boundaries:

- **Single runtime per data directory**: The CLI acquires a `.cli.pid` process lease. Run multiple kernels inside one runtime instance (`kernel.start` / `runtime.start`). Use a separate `MIXIA_HOME` for each trust boundary.
- **Runtime enforcement, not an OS sandbox**: Path resolution rejects directory traversal, absolute paths, non-portable names, and symlink/junction escapes—and locks, mutexes, and grants govern all operations through Mixia. External host processes can bypass them, so keep `$DATA_DIR` private and do not install untrusted packs.
- **Private persistence**: History journals (`history/`) and session checkpoints (`workspaces/.runtime/`) are stored as plaintext JSON Lines/JSON files with restricted permissions (`0o700`/`0o600`). Resuming a session carries kernel history into a fresh task tree without replaying in-flight calls or restoring prior grants.
- **Headless & local-only**: The CLI opens no network listening sockets and disables shell and script execution packs by default.
- **Operational caveats**: Cancellation and timeouts rely on cooperative tools, in-flight model requests may overshoot token/cost budgets until usage is reported, and private journals and checkpoints still use synchronous persistence. Await runtime creation, kernel startup, configuration loading and all workspace I/O. Independent file operations can overlap. Fork and merge reserve the participating trees until cleanup finishes.

---

## Project Status & Roadmap

- **Phases 1–5 (Core, Syscalls, Abilities, Workspaces, Filesystem & Sharing)**: Implemented and covered by automated unit tests.
- **Phases 6–7 (Model Adapters & Headless JSON-RPC 2.0 Server)**: Implemented across 7 packages and 27 JSON-RPC 2.0 methods, verified with scripted provider runs and unit tests.
- **Phase 8 (Persistence, Context Compaction & Recall)**: Checkpoints, session resume/delete, deterministic compaction, persisted tool-result views (`view-*`), and bounded task-scoped recall are implemented.
- **Phase 9** implements [filesystem write locks](docs/design/access.md#10-file-locking) (9.1), the [shared worker pool](docs/design/worker-and-container-sharing.md) (9.1a), bidirectional `mixia-rpc` transport (9.3), and [`mixia-daemon`](docs/daemon.md) (9.4) with home initialization (`--init`), heartbeat supervision, crash recovery without auto-replay, version switching with rollback, `secrets.env` isolation, and a multi-client HTTP + WebSocket JSON-RPC 2.0 gateway. Planned work includes execution adapters (9.2), permission-isolated Bash, Python and Node.js Docker sandboxes (9.5–9.6), Git worktrees (9.7) and privileged host tools (9.8).
- **Next milestones** include live multi-worker website MVP acceptance, long-session compaction benchmarks and machine-readable client schemas.

See the full roadmap and verification records in [docs/plan.md](docs/plan.md#15-implementation-roadmap).

---

## Documentation

| Document | Contents |
|---|---|
| [Daemon Reference (`mixia-daemon`)](docs/daemon.md) | Home `--init`, `daemon.toml`, `secrets.env`, bearer auth, version registry/switching, recovery, and HTTP/WS gateway |
| [API Reference (JSON-RPC 2.0)](docs/api.md) | Wire protocol, error codes, notifications, batches, `rpc.hello`, `server.heartbeat`, `server.drain`, and all core methods |
| [Data Directory & Configuration](docs/configuration.md) | `$DATA_DIR` layout, `config.toml`, context budgets, workers, skills, and `config.global` |
| [Architecture & Roadmap](docs/plan.md) | Package layout, phase status, verification history, scenario checklist, and next steps |
| [Agents, Tasks & Syscalls](docs/design/agents.md) | Kernel/worker model, task lifecycle, deliverables, recursive delegation, and core syscalls |
| [Abilities, Workspaces & Files](docs/design/access.md) | Permission hierarchy, escalation, revocation, forks, three-way merges, and file locking |
| [Context, Scheduling & Models](docs/design/runtime.md) | Context assembly, mailboxes, scheduler limits, event stream, and model/skill abstractions |
| [Context Compression & Recall](docs/design/compression.md) | Immutable message journals, deterministic compaction, and permission-checked backward recall |
| [Contributor Guidelines](AGENTS.md) | Project boundaries, functional/modular coding standards, verification order, and Commitizen checks |

---

## Development & Contributing

Mixia follows strict functional and modular engineering standards enforced by TypeScript, ESLint (zero warnings), Prettier, and Commitizen:

- Pure functions, composition, and typed factories—no classes or inheritance
- Flat control flow (no nested loops or conditionals) with braced multi-line control bodies
- Focused single-responsibility modules at or below 300 lines with descriptive comments on every function and export
- Keep `README.md` and `README.zh-CN.md` synchronized when features, architecture, APIs, packages, configuration, or project status change
- Conventional Commit messages validated via Commitizen (`cz check --message "<message>"`)

```bash
yarn typecheck      # Build and type-check all TypeScript project references
yarn format         # Auto-fix ESLint issues and format with Prettier
yarn lint           # Run ESLint with --max-warnings 0 (including custom documentation & control-flow rules)
yarn format:check   # Verify Prettier formatting across the workspace
yarn test           # Build all packages and run the Node.js unit test suite
```

---

## License

Released under the [MIT License](LICENSE).
