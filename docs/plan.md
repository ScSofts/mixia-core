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
| `mixia-openai` | `packages/providers/mixia-openai` | `provider` converts model requests, validates responses and reports usage. |
| `mixia-cli` | `packages/apps/mixia-cli` | Lean headless JSON-RPC 2.0 core stdio server (`mixia-rpc`), process lease and API method wiring. |
| `mixia-daemon` | `packages/apps/mixia-daemon` | Local management (`init`, `run`, `status`, `restart`, `stop`), `daemon.toml`, bearer auth, core version registry/switcher, process supervision, crash recovery and multi-client HTTP + WebSocket gateway. |

The [task registry](../packages/core/mixia-core/task/registry.ts) tracks ownership and lifecycle.
[Task state](../packages/core/mixia-core/task/state.ts) holds private mailboxes.
The CLI loads [configuration](configuration.md) and injects providers and packs
through [core contracts](../packages/core/mixia-core/contracts.ts).

## 15. Implementation roadmap

**Status on 2026-12-21.** Phases 1–5 and Phase 9 steps 9.0–9.6 (including the
persistent `mixia-runtime` Docker container, direct Unix-socket transport and Linux
`rslave` live RO/RW mounts) are implemented and verified. Phases 6–7 are exercised
with scripted provider responses; live model acceptance is open. Phase 8 and Phase 9
steps 9.7–9.8 remain in progress.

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

Connected the OpenAI Responses and compatible Chat Completions adapters to the
inference loop. Workers start with selected context, one of the default presets
(`common`, `config-global`) or a host-defined preset, and selected skills. Scripted
responses exercised tool selection, review and revision. Live model behavior remains
unverified.

**Acceptance criterion:** A model-driven kernel spawns a model-driven worker, inspects
its deliverable, and requests a revision.

### Phase 7 — Agent server MVP

The CLI now serves a trusted local client over stdin and stdout. Versioned JSON Lines
messages replace interactive commands and rendered reports. Clients can start multiple
kernels, inspect tasks and locks, handle requests and cancel work. A pending
`task.wait` leaves the connection available for permission decisions. The
[website scenario](#18-mvp-success-definition) still needs a live provider run.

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

### Message and history integration

All seven packages passed type checking and the build. ESLint reported zero
warnings and Prettier passed. Nine unit tests covered the original runtime
scenarios plus message grouping, generic pagination, bounded recall, compaction,
recovery and revoked access. Additional checks exercised both provider adapters
with mock responses, rejected the obsolete compression setting, loaded a legacy
checkpoint and deleted a session through an authorized cleaner.

Live model quality, token estimates and latency on long sessions still need
measurement. Media blocks currently represent references only.

### Results recorded on 2026-12-17

`yarn typecheck` and `yarn build` passed across all six packages. Ad hoc checks
used scripted tasks and mocked provider responses.

| Area | Observed result |
|---|---|
| JSON Lines v1 | All 22 methods ran. Invalid requests were rejected. A pending wait allowed approval and cancellation, and a saved session resumed. |
| CLI and configuration | Missing `config.toml` produced the initialization hint. Invalid flags, unknown settings and incorrect TOML types were rejected. Fresh installs retained `common` and `config-global`. |
| Global settings | The runtime denied `common` access. With explicit grants, `config-global` saved a model change that loaded on restart. Attempts to change the endpoint or reuse a stale revision failed. |
| Extension contracts | Invalid tool arguments failed before execution. A rejected pack left no abilities registered. Host calls rejected a string in place of an approval boolean. |
| Provider adapters | Both adapters accepted valid mock responses. An invalid message failed before network access and negative token usage was rejected. |

### Results recorded on 2026-12-15

`yarn typecheck` and `yarn build` passed. Local checks ran on Windows with Node.js
26.13.1 and Yarn 1.22.22. These were ad hoc checks. The first checks predated the unit tests.

| Area | Observed result |
|---|---|
| Configuration | Missing settings produced an initialization hint without creating files. Repeating initialization preserved edits. Worker instructions, skill selection, kernel memory isolation and workspace model overrides passed local checks. |
| Scheduling and cancellation | Nested tasks completed with one inference slot. Cancelling a three-level tree held the lock until an active tool stopped. |
| Permissions and privacy | Requests reached an authorized parent or the user. Recursive revocation interrupted an active tool. Siblings retained separate grants and workers received no private kernel prompt. |
| Shared storage | Two kernels writing the same document revision produced one success and one conflict. Traversal, a Windows junction escape and writes to locked paths were rejected. |
| Forks and merges | Independent edits merged. Repeated merges used the saved baseline. Conflicting edits and directory deletion against a new child file surfaced for review. |
| File limits and transfers | A 201-line read continued after line 200. A 2,049-byte write failed. A split emoji resumed intact. A 1 MiB binary survived transfer and recovery. |
| Local API and recovery | A scripted client handled approval during `task.wait`, cancellation and recovery. Live and archived JSON reports matched. Private prompts and raw failure text stayed out of the stream. |

The scripted website run used one programmer worker. The kernel obtained transfer
approval, inspected a draft, requested a correction on the same `tid`, read the revised
HTML, accepted it and updated `WORKSPACE.md`. No OpenAI key was available. The run
did not exercise live model decisions, separate design and implementation workers
or browser rendering.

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
| Worker reads 201 lines | Response stops at the first applicable limit |
| Worker writes 2,049 bytes | Runtime rejects the write |
| Worker copies a large binary file | Native copy succeeds with appropriate permissions |
| Host modifies a locked global file | Receive `LOCKED`, wait or cancel the owner, then retry |
| A move conflicts at its second path | Neither tree changes and no partial reservation remains |
| A task writes under its own directory lock | Operation finishes while the task retains its lock |
| A sandbox execution is cancelled | Stop descendants and revoke mounts (or quarantine) before releasing scopes |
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
