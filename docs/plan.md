# Mixia Core — A Syscall-Based AI Agent Runtime

This document describes the target architecture for the `mixia-core` branch.
For the current implementation, see [progress by phase](#15-implementation-roadmap),
[verification results](#16-verification-plan) and [next steps](#19-next-steps).
The [README](../README.md) covers setup and runtime boundaries. The [API reference](api.md)
defines the messages exchanged with clients.

## Runtime design

- [Agents, tasks and syscalls](design/agents.md)
- [Abilities, workspaces and files](design/access.md)
- [Context, scheduling and models](design/runtime.md)
- [Context compression and recall](design/compression.md)
- [Shared worker pool and process ownership](design/worker-and-container-sharing.md)

## 14. Project structure

The ten Yarn Classic workspaces are grouped by architectural layer (`packages/core/*`,
`packages/packs/*`, `packages/providers/*`, `packages/apps/*`) with strict TypeScript
project references. Each package exposes its public API through `index.ts`.

| Package | Path | Responsibilities |
|---|---|---|
| `mixia-history` | `packages/core/mixia-history` | Generic history streams, indexes, queries, search and JSON Lines storage. Core owns messages, authorization, compaction and recall. |
| `mixia-rpc` | `packages/core/mixia-rpc` | Bidirectional JSON-RPC 2.0 JSON Lines transport: bounded framing, capability negotiation (`rpc.hello`), deadlines, `rpc.cancel`, drain and stream backpressure. |
| `mixia-core` | `packages/core/mixia-core` | `contracts`, `schema` and `shared` define types, validation and common operations. The runtime coordinates tasks, permissions, inference and workspace storage. |
| `mixia-config` | `packages/core/mixia-config` | Runtime configuration loading, TOML decoding/validation, worker/skill discovery and the authorized `config.global` pack. |
| `mixia-fs` | `packages/packs/mixia-fs` | `tools` contains file operations, locks and asset verification. |
| `mixia-share` | `packages/packs/mixia-share` | `transfer` determines the direction and permissions for cross-workspace transfers. |
| `mixia-sandbox` | `packages/packs/mixia-sandbox` | Docker-backed Bash, Python and Node.js sandbox execution with direct Unix-socket transport, Linux `rslave` live RO/RW mount switching, portable recreation fallback, quarantine ledger and orphan reconciler. |
| `mixia-openai` | `packages/providers/mixia-openai` | `openai-responses` and `openai-completions` adapters with `reasoning_effort`, multi-tool-call decoding, transient retry and usage reporting. |
| `mixia-cli` | `packages/apps/mixia-cli` | Lean headless JSON-RPC 2.0 core stdio server (`mixia-rpc`), process lease and API method wiring. |
| `mixia-daemon` | `packages/apps/mixia-daemon` | Local management (`init`, `run`, `status`, `restart`, `stop`), `daemon.toml`, bearer auth, core version registry/switcher, process supervision, crash recovery and multi-client HTTP + WebSocket gateway. |

The [task registry](../packages/core/mixia-core/task/registry.ts) tracks ownership and lifecycle.
[Task state](../packages/core/mixia-core/task/state.ts) holds private mailboxes.
The CLI loads [configuration](configuration.md) and injects providers and packs
through [core contracts](../packages/core/mixia-core/contracts.ts).

## 15. Implementation roadmap

**Status on 2026-12-21.** Phases 1–7 and Phase 9 steps 9.0–9.6 (including the
persistent `mixia-runtime` Docker container, direct Unix-socket transport, Linux
`rslave` live RO/RW mounts, mandatory Docker sandboxes, multi-model `[models.<id>]`
routing, `reasoning_effort` and live `model.switch` with compact-before-switch)
are implemented and verified with both automated tests and live OpenRouter + Docker
end-to-end runs. Phase 8 (optional model-generated prose summaries) and Phase 9
steps 9.7–9.8 (Git worktrees and `mixia-host`) remain open.

### Phase 1 — Foundation

Set up the Yarn workspaces, TypeScript builds and `AGENTS.md`. Core now defines UUIDv7
task IDs, lifecycle states, extension contracts, structured errors and an asynchronous
event stream. Hosts can inject an executor or route inference to registered models.

**Acceptance criterion:** Core contracts compile independently of any model provider.

### Phase 2 — Task runtime and syscalls

Implemented the in-memory registry, inference scheduler, ordered mailboxes and
`spawn`, `kill`, `wait` and `send`. Parents review submitted deliverables and can
request revisions on the same task. Cancellation waits for active work to stop
before releasing locks.

**Acceptance criterion:** An injected executor runs nested tasks, exchanges messages,
submits results, receives revisions, and terminates correctly.

### Phase 3 — Ability system

Added ability packs, explicit delegation, permission requests and recursive revocation.
The runtime expands grants into registered leaves, filters visible tools and rechecks
permissions against each call's arguments. Requests go to the nearest ancestor with
the required grants or to the user when no ancestor holds them.

**Acceptance criterion:** Children cannot execute or delegate operations beyond their
effective authority.

### Phase 4 — Workspaces and locking

Implemented local workspaces, shared global storage, path checks, write locks and
kernel-only document updates with revision checks. Forks retain a common ancestor.
After a successful merge, the next merge in the same direction uses the last merged
source tree as its baseline. Promise-based workspace I/O keeps the event loop
available during transfers and snapshots. Locks coordinate callers within one runtime.

**Acceptance criterion:** Multiple kernels share files safely and detect conflicting
updates without losing changes.

### Phase 5 — Filesystem and sharing abilities

Added progressive UTF-8 reads, revision-checked edits, recycling and recovery, native
copies and moves, and directional transfer grants. The filesystem pack also provides
`verify.asset` to compare a workspace file with a global reference by SHA-256.

**Acceptance criterion:** Authorized workers manipulate files and transfer large assets
while respecting permissions and locks.

### Phase 6 — Model integration

Connected `openai-responses` and `openai-completions` adapters to the inference loop
with `reasoning_effort` support, multi-model `[models.<id>]` routing, per-model
context windows, live `model.switch` (with automatic compact-before-switch), multi-tool-call
decoding and bounded transient transport retries. Workers start with selected context,
one of the default presets (`common`, `config-global`) or a host-defined preset, and
selected skills. Verified with both scripted unit tests and live OpenRouter multi-model
kernel + worker sandbox runs.

**Acceptance criterion:** A model-driven kernel spawns a model-driven worker, inspects
its deliverable, and requests a revision.

### Phase 7 — Agent server MVP

`mixia-cli` serves trusted local stdio clients over JSON Lines (`mixia-rpc`) and
`mixia-daemon` exposes authenticated HTTP + WebSocket JSON-RPC 2.0 endpoints. Clients
can start multiple kernels, inspect tasks, models and locks, switch models/effort live,
handle permission requests and cancel work while `task.wait` remains pending. The full
multi-worker browser-verified [website scenario](#18-mvp-success-definition) remains a
final UI/browser check.

**Acceptance criterion:** A user delegates a real project to a kernel and receives
validated deliverables through the API.

### Phase 8 — Persistence and advanced capabilities

The server saves plaintext checkpoints and exposes `session.list`, `session.resume` and `task.report`.
Recovery carries kernel history and outcomes into a new tree without restoring grants,
locks or in-flight calls. Context trimming preserves the current assignment and drops
older turns. Cost estimates use configured rates. Reports return task metadata,
deliverables and totals for clients to consume. Core compacts older exchanges
into bounded extracts with source references. Model-generated summaries remain open.

### Phase 9 — Write locks and supervised execution

[Issue #2](https://github.com/ScSofts/mixia-core/issues/2) spans the current
filesystem and future command execution. [Issue #1](https://github.com/ScSofts/mixia-core/issues/1)
defines the supervision and isolation model. Keep the local stdio API and trusted
pack contracts usable throughout. See [process boundaries](design/agents.md#2-system-architecture)
and [write scopes](design/access.md#10-file-locking).

| Step | Deliverable and acceptance |
|---|---|
| 9.0 | Align the design around independent environments and daemon supervision. |
| 9.1 | Reserve filesystem writes atomically. Conflicts leave no changes or partial locks. Preserve explicit task locks. |
| 9.1a | Local CLI agent processes and a shared worker pool. Verify one-slot delegation, deadlock detection, fair admission, resizing and isolated crashes. |
| 9.2 | **Done.** Injected typed execution lifecycle hooks (`ExecutionLifecycleHooks`, `ContainerOwnerKey`, non-parkable execution guards and workspace-replace invalidation) into `mixia-core`, verified with fake adapters. |
| 9.3 | **Done.** Extracted `mixia-rpc` with capability negotiation (`rpc.hello`), bounded bidirectional calls, deadlines, `rpc.cancel`, backpressure and backwards compatibility for existing clients. |
| 9.4 | **Done.** Built `mixia-daemon` with home initialization (`init`), supervision, heartbeats, backoff/circuit breaker, reconcilers, interrupted-session recovery without side-effect replay, version registry/switching with rollback, transport environment filtering and authenticated multi-client HTTP + WebSocket gateway. |
| 9.5 | **Done.** Added `mixia-sandbox` with Bash, read-only workspace defaults, protected `WORKSPACE.md` / `workspace-config.toml`, atomic `lock_scopes`, kernel read-only sandboxes, direct Docker Unix-socket transport, Linux `rslave` live RO/RW mounts, containerized `mixia-runtime`, merge invalidation, descendant termination, quarantine and orphan reconciliation. |
| 9.6 | **Done.** Added Python (`sandbox.python`) and Node.js (`sandbox.node`) alongside Bash with independent image, resource and network policies and strict compatibility fingerprinting preventing incompatible container sharing. |
| 9.7 | Introduce Git worktrees. Preserve uncommitted changes, lineage, protected files and merge conflict semantics. |
| 9.8 | Broker host operations through `mixia-host` with explicit grants, cancellation and audit records. |

## 16. Verification plan

### Results recorded on 2026-12-21

All 10 workspaces pass `yarn typecheck`, `yarn build`, `yarn lint` (zero warnings),
`yarn format:check` and the full automated test suite (`yarn test`: 80 passing tests,
plus the opt-in live Docker smoke test under `MIXIA_DOCKER_TESTS=1`).

| Area | Verified coverage |
|---|---|
| Core runtime & syscalls | Task ownership, recursive delegation, permission escalation/revocation, deadlock detection, batch syscalls, `WORKSPACE.md` revision mutex, atomic path locks, workspace fork/merge, and session checkpoint/resume |
| Context, views & compaction | Deterministic compaction, per-model `context_window` / `reserve_tokens`, bounded `view-*` pagination/search/regex over lazy file-backed views, persisted `<tid>.views.jsonl`, and `context-*` recall with revocation checks |
| Multi-model & reasoning effort | `openai-responses` (`reasoning: { effort }`) and `openai-completions` (`reasoning_effort`), `[models.<id>]` provider inheritance & secret isolation, live `model.switch` with compact-before-switch across child processes, and runtime default switching |
| Process pool & daemon | Dedicated kernel processes, reusable worker pool with context/ability replacement and cooperative parking, `mixia-rpc` bidirectional transport, HTTP/WebSocket bearer + WS ticket auth, version registry/rollback, crash recovery without side-effect replay, and redacted category logging |
| Docker sandbox (`mixia-sandbox`) | Mandatory hardened Docker containers (`--read-only`, `--cap-drop=ALL`, `--network=none`), direct Unix-socket transport, Linux `rslave` live RO ↔ RW switching (~62.7 ms end-to-end; ~1.7 ms mount toggle), stray-descendant/EBUSY fallback, quarantine, and startup reconciliation |
| Live Docker + OpenRouter E2E | Containerized `mixia-runtime` executed live multi-turn kernel + `common` worker runs against OpenRouter (`~deepseek/deepseek-pro-latest` + `~deepseek/deepseek-flash-latest` with `reasoning_effort`), mid-run `model.switch` with pre-switch compaction, sandbox Python verification, workspace artifact validation, and `WORKSPACE.md` update |

### Scenario checklist

Run TypeScript type checking after each implementation phase and verify its runtime
acceptance criteria. Run the focused unit tests with `yarn test` after implementation.

| Scenario | Expected behavior |
|---|---|
| Worker spawns a permitted child | Child receives the selected subset of abilities |
| Worker requests an unavailable grant | Request propagates upward |
| Parent permission is revoked | Dependent descendant grants become invalid |
| Worker modifies `WORKSPACE.md` | Runtime rejects the operation |
| Two kernels update the same revision | One succeeds and the other receives a conflict |
| Worker reads a large file (>300 lines or >8,192 bytes) | Returns a bounded preview with `truncated: true`, `next`, and a file-backed `call_id` for `view-*` |
| Worker writes an oversized text payload (>8,192 bytes or >300 lines) | Runtime rejects the write without silent truncation |
| Worker copies a large binary file | Native copy succeeds with appropriate permissions |
| Host modifies a locked global file | Receive `LOCKED`, wait or cancel the owner, then retry |
| A move conflicts at its second path | Neither tree changes and no partial reservation remains |
| A task writes under its own directory lock | Operation finishes while the task retains its lock |
| A sandbox execution is cancelled | Stop descendants and revoke mounts (or quarantine) before releasing scopes |
| Active task switches to a smaller-window model | Compacts history against the target model's context window before applying the switch; rejects with `LIMIT` if mandatory context cannot fit |
| Parent kills a nested task | Descendants terminate and locks are released |
| Worker submits incomplete work | Parent requests revision using the same `tid` |
| Workspace is forked | Files are copied without active tasks |
| Conflicting workspaces merge | Conflicts surface for review |
| Two kernels share a workspace | Files are shared while private contexts remain isolated |
| New workspace accesses `global` | Existing resources are available subject to grants |

## 17. Initial implementation assumptions

These defaults record proposed choices for implementation details left open during design.

| Decision | Initial default (Phases 1–8) | Target architecture (Phase 9+) |
|---|---|---|
| Language | TypeScript | TypeScript |
| Package management | Yarn workspaces | Yarn workspaces |
| Runtime | Node.js | Headless Node.js core with separate daemon supervision |
| Task identifiers | UUIDv7 | UUIDv7 |
| Worker workspace | Parent workspace | Parent workspace |
| Kernel coordination | Shared files and independent task trees | Shared files and independent task trees |
| Workspace storage | Local filesystem | Independent Git repository per regular workspace |
| Workspace fork | Directory snapshot copy | Linked `git worktree` branch |
| Workspace merge | File-tree three-way merge | Native Git three-way merge (protecting `WORKSPACE.md`) |
| Ability execution | In-process trusted packs | Trusted packs and injected execution adapters |
| Container volume boundary | Path and link checks in runtime | Read-only working files with authorized writable subdirectories |
| Initial task registry | In-memory | In-memory |
| Global workspace | Persistent singleton | Persistent singleton with scoped, authorized access |
| Ordinary file locks | Explicit task reservations | Mandatory operation locks alongside task reservations |
| `WORKSPACE.md` updates | Mutex with optimistic revision checking | Mutex with optimistic revision checking |
| Worker completion | Structured deliverable submission | Structured deliverable submission |
| Revision handling | Resume the same task | Resume the same task |
| First model provider | OpenAI | OpenAI |
| First client transport | JSON-RPC 2.0 over JSON Lines (stdio) | JSON-RPC 2.0 over JSON Lines (stdio) |
| Legacy code | Preserved on `backup/legacy`, no automatic migration | Preserved on `backup/legacy`, no automatic migration |

## 18. MVP success definition

A user asks a kernel to build a website using assets stored in the global workspace.
The kernel creates a plan, delegates design and implementation to specialized workers,
grants appropriate filesystem and sharing abilities, handles permission requests,
coordinates concurrent access, reviews the resulting files, requests corrections,
validates the finished website, updates `WORKSPACE.md`, and reports completion to the user.

Throughout this workflow, the runtime enforces task ownership, ability inheritance,
workspace boundaries, file locks, and cancellation. This is the reference scenario
for the new `mixia-core` architecture.

## 19. Next steps

### 1. Verify the website MVP with a live provider

Use the [website example](clients.md#example-project) in a fresh workspace with
a non-sensitive global asset. Record the provider, model and observed results here.
Keep credentials and private transcripts out of the verification notes.

- [ ] Confirm the kernel delegates design and implementation to separate workers.
- [ ] Inspect the requested transfer grant and confirm the asset reaches the workspace.
- [ ] Request a concrete correction and verify that the worker retains its `tid`.
- [ ] Check the final files and `WORKSPACE.md` against the accepted deliverable.
- [ ] Open the site in a browser at desktop and mobile widths. Verify that the asset
  loads and the layout and interactions work. The server has no browser pack.

### 2. Check failure and recovery paths

- [ ] Deny a transfer request and verify that the destination stays unchanged and
  the kernel reports the limitation or replans.
- [ ] Interrupt a session during a pending operation. Resume from its checkpoint
  and confirm that the new task tree checks existing files before retrying work.
- [ ] Exercise provider timeouts, malformed calls and concurrent budget exhaustion.
  Record the final task states, reported usage and any remaining locks.

### 3. Continue phase 8

Evaluate [context compression and recall](design/compression.md) on long sessions
before introducing model-generated summaries. Other
candidate work includes measuring responsiveness during large transfers, evaluating
asynchronous private journal persistence and publishing machine-readable schemas for client integrations.
Any graphical views belong in a separate client.

### 4. Continue phase 9

Steps 9.0–9.6 (execution contracts, `mixia-rpc`, `mixia-daemon`, `mixia-sandbox`
with direct Docker socket transport, Linux `rslave` live mount switching and the
containerized `mixia-runtime` packaging) are complete and benchmarked. Next steps
are Git worktrees (9.7), the privileged host broker `mixia-host` (9.8), live model
acceptance of the website MVP, and optional pack hot reload.
