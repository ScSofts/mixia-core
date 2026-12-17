<div align="center">

# Mixia

### An OS-Inspired, Syscall-Based Headless Runtime for Autonomous AI Agents

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-7%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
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
- **Minimal orchestration primitives**: Agents coordinate through stable syscalls—`spawn`, `wait` (`all` / `any`), `send`, `kill`, `review`, `submit`, `ability-*`, `context-*`, `view-*`, `knowledge-*`, and kernel-only `workspace-*` operations.
- **Structured deliverables & in-place revisions**: Workers submit typed deliverables (`summary`, `artifacts`, `verification`, `remaining_issues`). Parents inspect results, accept them, or send concrete revision instructions that resume the exact same task (`tid`) with its prior history intact.
- **Non-blocking event-driven scheduling**: Waiting for children, locks, or permission approvals releases inference capacity immediately. Configured depth, concurrency, per-model, active-task, round, token, and cost limits cascade across task trees.

### 2. Capability-Based Ability Packs & Runtime Authorization
- **Hierarchical permission trees**: Abilities are organized in packs (e.g., `fs.read.workspace`, `fs.write.global`, `share.copy.global.workspace`, `config.global.update`). Broad grants resolve to registered leaf abilities at grant time so newly registered tools never silently widen authority.
- **Upward permission escalation**: When a worker calls `ability-require`, the runtime routes the request to the nearest ancestor holding the required grants—or to the user through the kernel if no ancestor holds them. Approvals flow strictly down the requesting path without expanding sibling access.
- **Immediate recursive revocation**: Revoking a grant immediately updates model-visible tool schemas, invalidates dependent descendant grants, blocks queued calls, and interrupts active cancellable operations.
- **Zod 4 contract boundary**: Every extension tool declares a strict Zod schema (`z.strictObject(...)`). The runtime generates model-facing JSON Schema, validates arguments before authorization, and verifies required abilities dynamically against each call's arguments.

### 3. Workspaces, Forks, Three-Way Merges & File Locks
- **Isolated workspaces + singleton `global` storage**: Regular workspaces isolate project files and shared `WORKSPACE.md` knowledge while multiple kernels in the same workspace share files safely with independent private task trees. A persistent `global` workspace stores reusable templates, assets, and libraries subject to explicit grants.
- **Gitless snapshots & three-way merges**: Kernels can `fork` a workspace (copying files and `WORKSPACE.md` without active tasks, locks, or grants) and `merge` related workspaces back using common-ancestor three-way comparison that surfaces conflicting edits and directory conflicts for review.
- **Protected `WORKSPACE.md` updates**: Only kernels may update `WORKSPACE.md`, enforced via a runtime mutex and optimistic SHA-256 revision checks so no kernel holds a lock during model inference.
- **General tool-result limiting & `view` syscalls**: Every tool call receives a unique UUIDv7 `call_id`. Oversized outputs from any tool (including `fs.read`, `fs.list`, or custom packs) are capped by `[context.view]` (default **8,192 UTF-8 bytes or 300 lines**), stored in a private task-scoped `ViewStore` (bounded RAM cache + persisted `.views.jsonl` journal when persistence is enabled), and inspected on demand via `view-list`, `view-read` (line/offset seek & limit), `view-search` (literal search), and `view-match` (line-scoped regex match) with revocation rechecks. `fs.read` also retains an optional byte `offset` for lightweight chunked reads, while `fs.write` enforces the same byte/line write cap with SHA-256 revision checks. Cross-workspace transfers (`share.copy`, `share.move`) and `verify.asset` handle large binary files natively outside model context.
- **Explicit exclusive write locks**: Agents and hosts coordinate overlapping paths with exclusive modification locks and concurrent reads. Cancellation waits for active operations to stop safely before releasing locks.

### 4. Bounded Context Compaction, Private Recall & Checkpoints
- **Structured immutable message journals**: Powered by `mixia-history`, each agent records typed content blocks (text, tool calls, grouped tool results, references) in private append-only JSON Lines streams with chronological forward/backward paging and literal search.
- **Deterministic compaction with exact recall**: When context approaches the configured budget, Mixia preserves pinned instructions, assignments, and recent complete exchanges while compacting older work into bounded extracts with source references. Agents can retrieve exact historical evidence on demand via `context-list`, `context-search`, and `context-read`—scoped strictly to their own task and rechecked against current permissions.
- **Plaintext session checkpoints & clean deletion**: Clients can list saved sessions (`session.list`), resume a kernel in its workspace with prior kernel history (`session.resume`—without replaying in-flight calls or restoring old privileges), or permanently delete inactive session histories (`history.delete`).

### 5. Headless JSON-RPC 2.0 Local API
- **Standard JSON-RPC 2.0 over JSON Lines**: One UTF-8 JSON message per line on stdin/stdout with strict Zod validation, 25 methods, standard JSON-RPC 2.0 error codes (`-32700`..`-32603`) plus Mixia server codes (`-32000`..`-32010`), silent notifications, and batch arrays.
- **Real-time observability & liveness**: Unsolicited operational events stream as `runtime.event` JSON-RPC 2.0 notifications (`task_*`, `ability_*`, `tool_*`, `lock_*`, `workspace_*`). Pending `task.wait` calls never block concurrent `server.heartbeat`, `permission.decide`, `task.cancel`, or inspection requests.
- **Client owns presentation**: Mixia opens no network sockets and writes zero banners or prompts to stdout, making it straightforward to wrap in a terminal UI, desktop app, IDE extension, or automation harness.

### 6. Multi-Model, Preset & Skill Extensibility
- **Built-in & configurable worker presets**: Supplies only **`common`** and **`config-global`** by default—keeping the base installation minimal and unopinionated. Define any custom specialized workers and reusable `SKILL.md` modules in `$DATA_DIR/workers/` and `$DATA_DIR/skills/` with per-worker models, generation parameters, and compatible ability filters.
- **Pluggable model adapters**: Includes OpenAI Responses API (`openAI`) and OpenAI-compatible Chat Completions (`chatCompletions`) adapters, plus a clean `Model` / `Executor` contract for custom providers or deterministic scripted testing.

---

## Architecture

```text
                      User Applications (Web / Desktop / IDE)
                                         │
                                     (Web API)
                                         ▼
                  ┌──────────────────────────────────────────────┐
                  │       mixia-daemon (separate project)        │
                  │  Version Manager · Process Supervisor        │
                  │  Web API Gateway · server.heartbeat Monitor  │
                  └──────────────────────┬───────────────────────┘
                                         │ (JSON-RPC 2.0 over stdio)
                                         ▼
                         ┌───────────────┴───────────────┐
                         │                               │
                     Kernel A                        Kernel B
                         │                               │
                ┌────────┴────────┐             ┌────────┴────────┐
                │                 │             │                 │
            Worker A1         Worker A2     Worker B1         Worker B2
                │
          ┌─────┴─────┐
          │           │
     Worker A1.1  Worker A1.2

═════════════════════════════════════ Mixia Runtime ═════════════════════════════════════

   Syscall Dispatcher   ·   Event-Driven Scheduler   ·   Task Registry & Mailboxes
   Ability Catalog      ·   Authorization Engine     ·   Context Compaction & ViewStore
   Workspace Manager    ·   Exclusive File Locks     ·   Model Router & Event Stream

═════════════════════════════════════════════════════════════════════════════════════════

       Workspace A                 Workspace B                Global Workspace
    (files, WORKSPACE.md)       (files, WORKSPACE.md)     (shared assets & templates)
```

### Ecosystem: `mixia-core` & `mixia-daemon`

Mixia separates the headless agent kernel from network-facing process management:

- **`mixia-core`** *(this repository)* — Headless multi-agent runtime exposing a local JSON-RPC 2.0 (JSON Lines over stdio) interface with zero network listeners. Kernels and all of their workers run cooperatively inside the **same Node.js process**, and every task is **interruptible** with persisted checkpoints, histories, and `ViewStore` journals. Owns syscalls, authorization, workspaces, and (in Phase 9) Git `worktree` isolation + per-workspace Docker `node:vm` Ability Servers.
- **`mixia-daemon`** *(separate project)* — Sits above `mixia-core` as its trusted local stdio supervisor to manage `mixia-core` versions, sustain long-lived kernel processes, **recover automatically from kernel process crashes** (detecting exit or `server.heartbeat` timeouts and resuming cleanly via `session.resume`), and expose Web APIs for user applications (web UIs, desktop apps, IDEs, and integrations).

### Monorepo Packages

Mixia is organized into seven TypeScript Yarn Classic workspaces with strict project references and zero circular dependencies:

| Package | Responsibility |
|---|---|
| [`mixia-core`](packages/mixia-core) | Provider- and UI-independent runtime: contracts, Zod 4 schemas, task registry, scheduler, syscalls, authorization, workspaces, locks, compaction, and recall |
| [`mixia-history`](packages/mixia-history) | Generic typed append-only JSON Lines streams, sequence indexing, bidirectional cursor pagination, and literal search |
| [`mixia-cli`](packages/mixia-cli) | Headless JSON-RPC 2.0 server over stdio, process lease, 25 API methods (including `server.heartbeat`), and dependency wiring |
| [`mixia-config`](packages/mixia-config) | `$DATA_DIR` initialization, bundled templates, TOML decoding/validation, worker/skill loading, and authorized `config.global` pack |
| [`mixia-fs`](packages/mixia-fs) | Bounded UTF-8 filesystem tools (`fs.*`), lock tools, recoverable recycling, and SHA-256 `verify.asset` pack |
| [`mixia-share`](packages/mixia-share) | Directional cross-workspace native file transfers (`share.copy`, `share.move`) preserving binary payloads |
| [`mixia-openai`](packages/mixia-openai) | OpenAI Responses API and OpenAI-compatible Chat Completions provider adapters with structured message translation and usage reporting |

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

### 2. Initialize a Private Data Directory

Initialize `$DATA_DIR` once to install the default `config.toml`, `SOUL.md`, `memory.md`, worker templates, starter skill, and `global` workspace. Existing files are preserved if re-run.

```powershell
$DATA_DIR = Join-Path $PWD ".mixia"
node packages/mixia-cli/bin.js --init --path $DATA_DIR
```

> With `mixia` linked on `PATH`, you can run `mixia --init --path $DATA_DIR` and `mixia --path $DATA_DIR website`.

### 3. Configure a Model Provider and Start the Server

**OpenAI Responses API:**

```powershell
$env:OPENAI_API_KEY = "<your-api-key>"
node packages/mixia-cli/bin.js --path $DATA_DIR website
```

**OpenAI-compatible Chat Completions endpoint:**

```powershell
$env:MIXIA_CHAT_ENDPOINT = "https://your-provider.example/v1/chat/completions"
$env:MIXIA_MODEL = "your-model-name"
$env:MIXIA_CHAT_KEY = "<optional-api-key>"
node packages/mixia-cli/bin.js --path $DATA_DIR website
```

Optional pricing variables `MIXIA_INPUT_PRICE` and `MIXIA_OUTPUT_PRICE` (currency units per million tokens) enable runtime cost tracking and budget enforcement. The OpenAI key is never forwarded to `MIXIA_CHAT_ENDPOINT`. See [docs/configuration.md](docs/configuration.md) for all TOML settings, worker presets, and context budgets.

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
const runtime = createRuntime({
    directory: '.mixia/workspaces',
    model,
    models: { [model]: openAI() },
    limits: { depth: 4, concurrency: 3, rounds: 40, tokens: 100_000 },
})

runtime.catalog.register(filesystem(runtime.storage))
runtime.catalog.register(verification(runtime.storage))
runtime.catalog.register(sharing(runtime.storage))

if (!runtime.storage.list().includes('demo')) {
    runtime.storage.create('demo')
}

const tid = runtime.start(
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
- **Operational caveats**: Cancellation and timeouts rely on cooperative tools, in-flight model requests may overshoot token/cost budgets until usage is reported, and local workspace snapshot/merge/file operations run synchronously.

---

## Project Status & Roadmap

- **Phases 1–5 (Core, Syscalls, Abilities, Workspaces, Filesystem & Sharing)**: Implemented and covered by automated unit tests.
- **Phases 6–7 (Model Adapters & Headless JSON-RPC 2.0 Server)**: Implemented across 7 packages and 25 JSON-RPC 2.0 methods, verified with scripted provider runs and unit tests.
- **Phase 8 (Persistence, Context Compaction & Recall)**: Checkpoints, session resume/delete, deterministic compaction, persisted tool-result views (`view-*`), and bounded task-scoped recall are implemented.
- **Phase 9 (Designed — Git Worktrees, Docker Workspace Containers & `node:vm` Hot-Reload)**: Transitioning regular workspaces to independent Git repositories with `git worktree` forks, running hot-reloadable `node:vm` ability packs inside one standard Docker container per workspace, and dynamically updating container data-volume boundaries on permission changes via Linux `rshared` → `rslave` bind-mount propagation (see [docs/design/access.md](docs/design/access.md#76-container-runtime-and-dynamic-mount-boundaries)).
- **Next milestones**: Live multi-worker website MVP acceptance with real model providers, Phase 9 Git/Docker/`node:vm` implementation, long-session compaction benchmarks, and machine-readable client schemas.

See the full roadmap and verification records in [docs/plan.md](docs/plan.md#15-implementation-roadmap).

---

## Documentation

| Document | Contents |
|---|---|
| [API Reference (JSON-RPC 2.0)](docs/api.md) | Wire protocol, error codes, notifications, batches, `server.heartbeat`, and all 25 methods |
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
