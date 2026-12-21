# Abilities, workspaces and files

[Implementation plan](../plan.md)

## 6. Ability system

### 6.1 Ability hierarchy

An ability grants permission to perform an operation. Packs group related abilities.

```text
fs
├── read
│   ├── workspace
│   └── global
├── write
│   ├── workspace
│   └── global
├── create
├── copy
├── move
├── recycle
├── list
├── stat
└── lock

share
├── copy
└── move
```

Each filesystem operation has `workspace` and `global` scopes. Granting a parent ability
includes its registered descendants. For example, `fs.read` includes
`fs.read.workspace` and `fs.read.global`. Resolve broad grants into explicit leaves at
grant time so registration of new abilities cannot silently expand permissions.

### 6.2 Ability packs

```ts
type AbilityPack = {
    id: string;
    description: string;
    abilities: ReadonlyArray<AbilityDefinition>;
    tools: ReadonlyArray<ToolDefinition>;
};
```

Packs provide tool implementations, schemas, descriptions, and authorization requirements.
Each tool defines a Zod object for its arguments. The runtime derives JSON Schema
for the model, validates calls and checks any preset restriction and required grants.
A tool may require multiple abilities based on its arguments. For example, `fs.write`
resolves its required permission from the destination workspace. Future packs may include
web, Git, database, browser, image, video, audio, and document operations.

#### Execution boundaries

The host injects trusted packs into the core runtime. Filesystem and sharing tools
use the same storage and lock manager as host requests. General-purpose execution
will go through an injected adapter after argument validation and ability checks.
The daemon will independently validate privileged requests and control the physical
environment. Keep Docker and host APIs outside core. Pack hot reload is deferred.

### 6.3 Inheritance

Children receive an explicitly selected subset of the parent's effective abilities.

```text
Kernel    fs.read, fs.write, fs.create, share.copy
└── A     fs.read.workspace, fs.write.workspace
    └── B fs.read.workspace
```

B cannot independently obtain `fs.write.workspace`. A can delegate it because A holds it.

### 6.4 Ability management syscalls

| Syscall | Purpose |
|---|---|
| `ability-require` | Request additional abilities from the parent |
| `ability-append` | Grant additional abilities to a child |
| `ability-revoke` | Remove abilities from a child |
| `ability-list` | Inspect effective abilities |
| `ability-decide` | Approve or deny a pending request routed to this agent |

Example arguments for `ability-require`:

```json
{
  "abilities": ["fs.write.global"],
  "reason": "Save a reusable website template."
}
```

### 6.5 Permission escalation

A parent can approve requests within its effective authority. Requests beyond that
authority travel upward. Only the kernel presents requests to the user. Users can
inspect, append, or revoke grants through the kernel.

For example, if B requests `fs.write.global` and A lacks it, A forwards the request
to the kernel. If the kernel also lacks it, the kernel asks the user. Approved grants
travel down the requesting path without expanding sibling permissions.

### 6.6 Revocation

Revocation takes effect immediately for subsequent operations throughout the affected
subtree. The runtime revalidates permissions before each execution, updates model-visible
tools, invalidates dependent descendant grants, blocks unauthorized queued operations,
and safely interrupts active operations where supported. Restoring a parent grant does
not automatically restore revoked descendant grants.

## 7. Workspaces

### 7.1 Regular workspaces

Kernels in one workspace share files, `WORKSPACE.md` and a lock table. Each owns
its task tree, conversation and grants. Workspace data survives the creation,
replacement and removal of execution environments.

### 7.2 Global workspace

```text
workspaces/
├── global/
│   ├── WORKSPACE.md
│   ├── assets/
│   ├── templates/
│   ├── references/
│   └── libraries/
├── workspace-a/
│   ├── workspace-config.toml
│   └── WORKSPACE.md
└── workspace-b/
    ├── workspace-config.toml
    └── WORKSPACE.md
```

Exactly one persistent `global` workspace exists per storage environment. All current
and future workspaces access the same files subject to explicit grants. The host
maintains its `WORKSPACE.md`. Grants to transfer particular resources do not grant
general access to global storage. Users and agents honor the same locks.

### 7.3 Workspace operations

Only the user manages workspaces through the [runtime API](../api.md). The daemon
forwards requests to the supervised runtime, which handles storage, locking and
lineage. Global storage remains independent of snapshots and merges.

A syscall acts on the calling task, its permitted relatives or its assigned
resources. Even a kernel cannot list, create, fork or merge workspaces, inspect
another workspace's knowledge or choose a different workspace for a child.
To run isolated work, use `workspace.fork` and start a kernel in the destination.
Any future ability for delegated administration must check its grant and call
the runtime API. It must not add a syscall or access storage management directly.

### 7.4 Fork

A fork copies working files, knowledge and workspace settings into a new directory.
The shared baseline records lineage. Tasks, grants, pending requests and locks stay
with the source. A future Git backend will checkpoint uncommitted changes before
creating a linked worktree. The host will keep repository metadata private.

### 7.5 Merge

Compare both trees against the shared baseline. Conflicts block the whole merge.
Keep destination settings and require explicit review of both knowledge revisions.
Reserve every changed destination path together before staging. Serialize merges
with knowledge updates and advance the baseline only on success.

Staging currently replaces the destination directory. Before supporting persistent
mounts, drain active executions and invalidate mounts across replacement or change
the merge strategy to preserve mounted directories. A future Git implementation
must preserve these conflict, review and locking rules.

### 7.6 Execution environments

When enabled in `daemon.toml`, `mixia-sandbox` starts one hardened Docker
container per occupied worker slot (`worker:<slot>`) and one strictly read-only
workspace container per active kernel (`kernel:<tid>`). Consecutive commands in
the same assignment reuse it only when the workspace, mount epoch, toolchain,
image, network policy, resource caps and writable scopes match identically.
Incompatible policies or reassignments recreate the container.

- Expose only the active project workspace at `/workspace`, read-only by default.
  Keep configuration, journals, credentials, global storage and runtime state
  outside the mount. Disallow `"."`, `WORKSPACE.md`, `workspace-config.toml` and
  `.runtime` in `lock_scopes` so protected files can only change outside the
  sandbox through `mixia-core` or authorized host packs.
- Require `lock_scopes` as an explicit list of existing authorized workspace
  subdirectories for workers. Kernels are unconditionally restricted to
  `lock_scopes: []` (read-only workspace, writable bounded `/tmp` and `/scratch`
  `tmpfs`), even when holding `sandbox.write.*` to delegate to workers.
- Reserve all scopes atomically via `storage.locks.withWrites` before enabling
  writable submounts (and `storage.locks.reading` for read-only runs). Run
  unprivileged (`--read-only`, `--cap-drop=ALL`, `no-new-privileges`, CPU/memory/PID
  limits) with `--network=none` unless both agent grant and host `allow_network`
  permit it.
- On cancellation, revocation, timeout or stray background descendants, kill and
  force-remove the container before releasing locks. Quarantine uncertain cleanup
  and reconcile orphaned containers before accepting overlapping writes after a
  restart or crash. Invalidate mounted containers before `workspace.merge` swaps
  the destination directory.

## 8. WORKSPACE.md

Kernels maintain this shared document for objectives, architectural decisions,
conventions, discoveries, coordination notes, and outstanding issues. Its Markdown
structure remains flexible.

| Operation | Kernel | Worker |
|---|---|---|
| Read own workspace document | Allowed | Allowed |
| Update | Mutex required | Denied |
| Acquire update mutex | Allowed | Denied |
| Delete or rename | Denied | Denied |
| Replace indirectly | Protected | Denied |

These restrictions override broad filesystem grants and apply to transfers and merges.
Workers can send discoveries to their parent for a kernel to record.

### Concurrent updates

1. Read the document and revision.
2. Prepare changes outside the mutex.
3. Acquire the document write lock as the runtime mutex.
4. Verify the expected revision.
5. Commit atomically if the revision matches.
6. Release the mutex on success or failure.

A stale revision produces a conflict. The kernel rereads the document and reconciles
its changes. No kernel needs to hold the mutex during model inference.

## 9. Filesystem

### 9.1 Filesystem tools

Use `fs.read`, `fs.list` and `fs.stat` for inspection. `fs.create` creates files or
directories and `fs.write` edits existing files. `fs.copy`, `fs.move` and `fs.recycle`
operate within a workspace. Use `fs.lock`, `fs.unlock` and `fs.locks` to manage
[task reservations](#10-file-locking).

Resolve paths against authorized workspace roots. Prevent traversal, unauthorized
absolute paths, and escapes through filesystem links.

### 9.2 Content limits & tool-result views

`context.view` limits inline content to 300 lines or 8,192 UTF-8 bytes by default.

- Every tool call receives a unique runtime-issued UUIDv7 `call_id`. The runtime
  stores the full normalized output in the task's private `ViewStore` (backed by a
  bounded RAM cache and persistent `<tid>.views.jsonl` when persistence is enabled).
  Outputs exceeding the configured limit return a bounded UTF-8 preview with
  `call_id` and preserved scalar metadata (such as `revision` and `size`).
- Agents inspect stored tool outputs by `call_id` through builtin `view` syscalls:
  `view-list`, `view-read` (seek by 1-based `line` or UTF-8 byte `offset`, with
  `max_lines`/`max_bytes`), `view-search` (literal search), and `view-match`
  (line-scoped regex match). Every `view-*` call enforces task isolation and
  rechecks revoked grants.
- `fs.read` and `knowledge-read` return one bounded initial page
  while binding the returned `call_id` to the entire file at the stat version observed
  when the view was created. Both byte and line limits apply to returned output without
  restricting the underlying view. While `truncated`, agents may pass `next` as
  `offset` for raw byte paging or call `view-read`, `view-search` and `view-match` with
  `call_id` to access the entire file, including content outside the initial page.
- File-backed `view-*` calls use positional reads for byte pagination, chunked seeking
  for line pagination, and streaming scans for literal search and regex matching. Every
  subsequent access rechecks permissions, workspace scope and file version consistency,
  returning `CONFLICT` if the file has changed or been removed.
- Whole-file SHA-256 revisions accompany complete byte reads. Partial reads reuse a
  known digest or omit it. Request `include_revision: true` for edits. It can scan
  the file once. `fs.stat` hashes by default. Pass `include_revision: false` for metadata alone.
- Writes (`fs.write`, `fs.create`, `knowledge-update`) reject oversized input
  without silent truncation, support bounded append and byte-range replacement, and
  validate the expected SHA-256 revision.
- Native copies and moves are exempt because file contents stay outside model context.

### 9.3 Cross-workspace transfers

Prefer `share.copy` for cross-workspace copying. Example arguments:

```json
{
  "source": {"workspace": "global", "path": "templates/website"},
  "destination": {"workspace": "current", "path": "website"}
}
```

Transfer grants specify authorized sources and destinations. `share.move` additionally
requires authority to remove the source. Both operations preserve binary content,
support large files, avoid consuming model context, and respect locks and protected
files. Manual reading and rewriting remains permitted with the corresponding abilities
and per-call limits.

## 10. File locking

All ordinary filesystem mutations in a runtime require exclusive path reservations.
Authorization and path isolation apply independently. A lock confers no ability and
children never inherit it. Readers can continue under ordinary write locks.

| Mutation | Required reservation |
|---|---|
| Create, edit, recycle or restore | Affected file or directory |
| Copy, including a global transfer | Destination tree |
| Move, including a global transfer | Source and destination trees together |
| Merge | All changed destination paths together |
| Kernel knowledge update | Protected document under its revision mutex and write lock |

Operations reserve their targets automatically after authorization. Compare complete
path segments within each workspace. A lock on `out` conflicts with `out/a` in
either acquisition order, while `output` and sibling paths remain independent.
A conflict returns `LOCKED` before any partial acquisition or mutation. Release
operation locks on success or failure without dropping the caller's longer-lived locks.

Await `storage.read` and `storage.mutate` for checked file operations. For multiple
targets await `storage.locks.withWrites` and await `storage.writable` inside the
callback. Unreserved targets return `DENIED`. Locks remain until the callback settles.
Fork and merge exclude active I/O across affected trees, including directory swaps.
Only explicit task locks publish path events.

Use `fs.lock` to hold a path across calls. It supports cancellable waiting with a
timeout. Release it with `fs.unlock` or on task submission or termination after
outstanding work stops. Host mutations respect the same reservations, including in
`global`. This in-memory coordination covers cooperating callers within a runtime.
External commands will also require the mount enforcement described in §7.6.
