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

A workspace provides an isolated filesystem and shared project knowledge. Multiple
kernels share ordinary files, `WORKSPACE.md`, and file-lock state. Each owns its
conversation, to-do list, task tree, and grants independently.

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
and future workspaces access the same files. The host maintains its `WORKSPACE.md`.
It has no kernel. Agents need explicit global abilities.
Locks apply equally to users and agents. Global access is confined to the reserved
workspace and grants no general access to the host filesystem.

### 7.3 Workspace operations

Expose workspace management through a kernel-controlled interface. Support `create`
for an isolated workspace, `list` for accessible workspaces, `fork` for snapshots,
and `merge` for related workspaces. Global content remains independent of forks and merges.

### 7.4 Fork

Create a consistent snapshot with a new workspace identifier, copies of ordinary files
and `WORKSPACE.md`, independent locks, and a recorded common ancestor for merging.
Exclude running tasks, conversations, active locks, and authority grants.

### 7.5 Merge

Use a three-way comparison against the common ancestor. Merge independent changes
automatically and present conflicts to the kernel. Respect destination locks. Changes
to `WORKSPACE.md` require kernel review and mutex protection. Support ordinary
directories without requiring Git.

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
3. Acquire the mandatory mutex through the runtime.
4. Verify the expected revision.
5. Commit atomically if the revision matches.
6. Release the mutex on success or failure.

A stale revision produces a conflict. The kernel rereads the document and reconciles
its changes. No kernel needs to hold the mutex during model inference.

## 9. Filesystem

### 9.1 Filesystem tools

| Tool | Purpose |
|---|---|
| `fs.read` | Read limited file content |
| `fs.write` | Write or modify limited file content |
| `fs.create` | Create files or directories |
| `fs.list` | Enumerate directory entries |
| `fs.stat` | Inspect file metadata |
| `fs.copy` | Copy within a workspace |
| `fs.move` | Move within a workspace |
| `fs.recycle` | Move files into recoverable storage |
| `fs.lock` | Acquire an exclusive write lock |
| `fs.unlock` | Release an owned lock |
| `fs.locks` | Inspect accessible locks |

Resolve paths against authorized workspace roots. Prevent traversal, unauthorized
absolute paths, and escapes through filesystem links.

### 9.2 Content limits & tool-result views

All inline tool results, `view-*` responses, optional chunked reads and text writes
are governed by `[context.view]` (default **300 lines or 8,192 UTF-8 bytes per call**,
whichever limit comes first):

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
- `fs.read` (and `knowledge-read` / `fork-knowledge`) reads full UTF-8 files up to
  `max_file_bytes` (default 2 MiB) so agents can search or regex-match them via
  `view-*`, while still accepting an optional byte `offset` for lightweight chunked
  reads without buffering the entire file.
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

Ordinary files support explicit agent-managed locks on canonical workspace paths.

```ts
type FileLock = {
    workspace_id: string;
    path: string;
    owner_tid: string;
    acquired_at: number;
};
```

Locks exclude other writers while allowing authorized reads. Block replacements,
moves, deletion, and conflicting directory operations. Locks grant no filesystem
permissions and do not pass to children. Acquisition supports timeouts.

Release locks on explicit unlock, submission, or termination. During cancellation,
wait for pending modifications to stop safely before release. Users must respect
locks even in `global`. They can wait for release or cancel the owning task.
