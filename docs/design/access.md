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

#### Hot-reloadable `node:vm` execution & Ability Server

Ability packs execute inside a dedicated **Ability Server** running in the workspace's
Docker container (one standard container per active workspace). Within the Ability Server,
each ability pack is loaded inside a Node.js `node:vm` context so packs can be
**hot-reloaded at runtime** without restarting the container or interrupting unrelated
tasks:

- **Atomic reload**: Compile the new module inside a fresh `vm` context and validate its
  `AbilityPack` contract and Zod schemas before swapping. Validation failures keep the
  previous pack version active.
- **In-flight isolation**: Tool executions already in flight finish on their bound
  revision; subsequent calls route to the newly activated revision.
- **No silent grant expansion**: Existing tasks retain only the leaf abilities resolved at
  grant time; newly introduced leaf abilities in a reloaded pack require explicit grants.
- **Security boundary separation**: `node:vm` provides module lifecycle isolation and
  hot-reload, **not** an OS security sandbox. OS-level process, filesystem, and network
  isolation is enforced by the per-workspace Docker container (see [§7.6](#76-container-runtime-and-dynamic-mount-boundaries)).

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

A regular workspace provides an isolated, **independently Git-versioned** filesystem
(`workspaces/<workspace-id>/.git`) and shared project knowledge (`WORKSPACE.md`).
Multiple kernels share ordinary files, Git history, `WORKSPACE.md`, and file-lock state.
Each kernel owns its conversation, to-do list, task tree, and grants independently.

Each active regular workspace runs a dedicated **standard Docker container** hosting its
Ability Server, binding the workspace filesystem through host-managed dynamic mount
boundaries.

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
│   ├── .git/
│   ├── workspace-config.toml
│   └── WORKSPACE.md
└── workspace-b/
    ├── .git/
    ├── workspace-config.toml
    └── WORKSPACE.md
```

Exactly one persistent `global` workspace exists per storage environment. All current
and future workspaces access the same files subject to explicit grants. The host
maintains its `WORKSPACE.md`. It has no kernel and no standalone workspace container;
authorized workspace containers receive `global` (or authorized subpaths) dynamically
via host bind mounts. Locks apply equally to users and agents. Global access is confined
to the reserved workspace and grants no general access to the host filesystem.

### 7.3 Workspace operations

Expose workspace management through a kernel-controlled interface. Support `create`
(initializing an independent Git repository), `list` for accessible workspaces, `fork`
via `git worktree`, and `merge` via Git three-way merges. Global content remains
independent of forks and merges.

### 7.4 Fork (`git worktree`)

Forking a workspace creates a linked **Git worktree** (`git worktree add -b fork/<id>`)
sharing the source workspace's object database while providing an independent working
directory, branch, lock set, and container instance:

- **Uncommitted state**: Before adding the worktree, Mixia snapshots any uncommitted
  working-tree edits onto a checkpoint commit/ref (or materializes them cleanly into the
  fork worktree) so in-progress work is never silently dropped.
- **Excluded state**: Running tasks, conversations, active locks, and authority grants
  are never copied into the fork.
- **Container & `.git` boundary**: Because a linked worktree's `.git` file points back
  to the parent repository's `.git/worktrees/<id>` metadata directory, the host runtime
  owns Git repository administration (`fork`, `merge`, `worktree remove`) and keeps
  parent `.git` metadata outside the fork container's writable mount boundary.

### 7.5 Merge

Merge a forked worktree branch back into its target workspace using **Git's native
three-way merge**:

- Clean non-conflicting changes merge automatically into the target workspace and record
  a merge commit.
- Conflicting edits surface structured conflict details to the kernel for review without
  silently discarding changes.
- Destination file locks are checked before applying updates. Changes to `WORKSPACE.md`
  still require explicit kernel review and mutex protection, and `workspace-config.toml`
  always retains the destination workspace's host-managed settings.
- Retired forks can be pruned cleanly via `git worktree remove` once their container stops.

### 7.6 Container runtime and dynamic mount boundaries

Mixia runs **one standard Docker container per active workspace** (including forks) to
host the workspace's Node.js Ability Server (`node:vm` hot-reloadable packs). Containers
run unprivileged (non-root UID, dropped Linux capabilities, resource limits, no network by
default unless explicitly granted).

When effective permissions change for tasks in a workspace, Mixia dynamically redefines
the container's filesystem visibility **without restarting the container** using Linux
mount propagation:

```text
Host (rshared mount root)                     Workspace Container (rslave mount)
/run/mixia/mounts/<workspace-id>/    ═══▶     /mnt/mixia/
├── workspace/   (bind ro/rw)                 ├── workspace/
└── global/      (mounted on demand)          └── global/       (absent until granted)
```

1. **Mount propagation setup**: The host marks the staging root (`/run/mixia/mounts`)
   `rshared` (`mount --make-rshared`) and starts each workspace container with a single
   bind mount (`--mount type=bind,source=/run/mixia/mounts/<id>,target=/mnt/mixia,bind-propagation=rslave`).
   Propagation is strictly one-way (host → container); the unprivileged container cannot
   perform mounts or escape its mount namespace.
2. **Dynamic grant expansion**:
   - By default, only the workspace working tree is mounted at `/mnt/mixia/workspace`
     (read-only if no task holds write grants, or `rw` when write grants are active).
   - When a task in the workspace receives `fs.read.global` or `share.copy.global.workspace`,
     the host performs `mount --bind -o ro <host-global> /run/mixia/mounts/<id>/global`;
     `rslave` makes `/mnt/mixia/global` immediately visible inside the running container.
   - When `fs.write.global` is granted, the host remounts that target read-write
     (`mount -o remount,bind,rw`).
3. **Dynamic revocation**: When a permission is revoked and no remaining active task in
   the workspace holds it, Mixia interrupts affected operations and runs `umount` (or
   lazy unmount after operation drain) on the host staging path, immediately removing the
   volume boundary from the container.
4. **Defense-in-depth granularity**: Because one container may serve multiple concurrent
   tasks in the same workspace with different grants, the container's active mounts form
   the **workspace permission ceiling** (the union of active grants in that workspace),
   while Mixia Core continues enforcing **strict per-task capability checks** before
   dispatching every tool call.
5. **Host privileges & platform portability**: Dynamic `mount`/`umount` on native Linux
   requires `CAP_SYS_ADMIN` on a small privileged host mount helper (never inside the
   workspace container). On Docker Desktop (Windows WSL2 / macOS VM), mount propagation
   must execute inside the Docker Linux VM rather than directly over host NTFS/APFS paths,
   with container recreation or host-mediated transfers as a fallback where dynamic Linux
   bind propagation is unavailable.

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
