# Agents, tasks and syscalls

[Implementation plan](../plan.md)

## 1. Vision

Mixia (`mixia-core`) is a headless agent backend inspired by operating system design. It coordinates
autonomous agents through a small set of syscalls, hierarchical permissions, shared
workspaces, and asynchronous task scheduling. Clients own interaction and rendering.
Mixia supplies structured results, permission requests and runtime events over local
JSON-RPC 2.0 stdio streams.

Network-facing Web APIs, persistent process supervision, and `mixia-core` version
management live in a separate companion project, **`mixia-daemon`**, which connects to
`mixia-core` as its trusted local JSON-RPC 2.0 client (monitoring liveness via
`server.heartbeat`) and bridges user applications (web, desktop, IDE, automation).

Users interact exclusively with kernel agents. Kernels understand user requirements,
formulate plans, delegate work, validate deliverables, and maintain project knowledge.
Workers execute assignments with explicitly granted abilities and selected context.
They may recursively delegate subtasks. The runtime enforces task lifecycle, permissions,
resource ownership, and workspace isolation independently of the model.

### Design principles

- Keep essential orchestration operations small and stable.
- Give each worker exactly one parent task.
- Delegate only the abilities needed for the assignment.
- Maintain an independent conversation for every agent.
- Communicate explicitly through messages, deliverables, and shared files.
- Allow agents to use different models, providers, and skills.
- Enforce permissions and resource constraints in runtime code.
- Register new ability packs, worker specializations, and providers independently.

## 2. System architecture

```text
                   User Applications (Web / Desktop / IDE)
                                     │
                                 (Web API)
                                     ▼
               ┌───────────────────────────────────────────┐
               │        mixia-daemon (separate project)    │
               │  Version Manager · Process Supervisor     │
               │  Web API Gateway · Heartbeat Monitor      │
               └─────────────────────┬─────────────────────┘
                                     │ (JSON-RPC 2.0 over stdio)
                                     ▼
                       ┌─────────────┴─────────────┐
                       │                           │
                   Kernel A                    Kernel B
                       │                           │
                ┌──────┴──────┐             ┌──────┴──────┐
                │             │             │             │
             Worker A1    Worker A2      Worker B1    Worker B2
                │
            ┌───┴────┐
            │        │
          Worker   Worker
          A1.1     A1.2

══════════════ Mixia Host Runtime (Control Plane) ══════════════

  Syscalls       Scheduler         Task Registry & Mailboxes
  Authorization  File Locks        Context / ViewStore
  Git Worktrees  Mount Controller  Model Router & Event Stream

════════════════════════════════════════════════════════════════
        │                                  │
        ▼ (IPC + Linux rslave mounts)      ▼ (IPC + Linux rslave mounts)
┌───────────────────────────┐      ┌───────────────────────────┐
│ Docker Container (WS A)   │      │ Docker Container (WS B)   │
│ Ability Server (node:vm)  │      │ Ability Server (node:vm)  │
│ /mnt/mixia/workspace (Git)│      │ /mnt/mixia/workspace (Git)│
│ /mnt/mixia/global (dyn.)  │      │ /mnt/mixia/global (dyn.)  │
└───────────────────────────┘      └───────────────────────────┘
```

| Component | Responsibility |
|---|---|
| `mixia-daemon` *(separate project)* | Manages `mixia-core` versions, sustains kernel processes across client disconnects, monitors `server.heartbeat`, and exposes Web APIs for user applications |
| Kernel agent | User interaction, planning, delegation, and validation |
| Worker agent | Task execution and recursive delegation |
| Runtime | Resource management, authorization, and invariant enforcement |
| Task registry | Task identity, ownership, and state |
| Scheduler | Task dispatch, concurrency, and cancellation |
| Syscall dispatcher | Agent orchestration and `view-*` / `context-*` operations |
| Ability registry | Ability definitions, Zod schemas, and hot-reload metadata |
| Ability Server (Docker) | Per-workspace container running hot-reloadable `node:vm` ability packs |
| Authorization engine | Permission resolution, enforcement, and mount-ceiling calculation |
| Mount controller | Dynamic Linux bind mounts (`rshared` → `rslave`) for container data volumes |
| Workspace manager | Per-workspace Git repositories, `git worktree` forks, and Git merges |
| Lock manager | File ownership and concurrent access |
| Message broker | Asynchronous parent-child communication |
| Model router | Model selection and inference |
| Event stream | Observable runtime activity |

### 2.1 Process model and crash recovery

Kernels and all of their workers execute inside the **same Node.js `mixia-core` process**
(sharing the in-process scheduler, task registry, mailboxes, and lock manager), while tool
execution is isolated inside per-workspace Docker Ability Server containers.

**All tasks are designed to be interruptible**: every inference turn, lock wait, permission
wait, and tool call honors `AbortSignal`, and state transitions checkpoint atomically with
persisted private journals (`messages`, `instructions`, and `views`). If a `mixia-core`
process crashes unexpectedly, **`mixia-daemon`** detects the failure (via process exit or
`server.heartbeat` timeout), restarts `mixia-core`, and resumes work cleanly through
`session.resume`—carrying forward saved kernel history and views into a fresh task tree
without stale in-memory locks or unverified half-applied grants.

## 3. Agents

### 3.1 Kernel agents

A kernel is the user-facing coordinator of a workspace. It maintains a private to-do
list, breaks objectives into tasks, selects workers, provides essential context and
abilities, and schedules independent work concurrently. It reviews deliverables,
requests additional permissions from the user, maintains `WORKSPACE.md`, and reports
progress and final results.

Multiple kernels may operate in the same workspace. They share files and workspace
knowledge while maintaining independent conversations, task trees, and to-do lists.

### 3.2 Worker agents

Workers reason independently, execute authorized tools, read shared workspace knowledge,
create subtasks, communicate with their parent and direct children, request abilities,
validate their children's work, and submit deliverables.

Workers cannot contact users directly, modify `WORKSPACE.md`, grant themselves authority,
control unrelated tasks, or access another agent's private conversation.

### 3.3 Worker presets

```ts
type WorkerPreset = {
    id: string;
    name?: string;
    description: string;
    model: string;
    generation?: Record<string, unknown>;
    system_prompt: string;
    skills: ReadonlyArray<string>;
    supported_abilities: ReadonlyArray<string>;
};
```

| Preset | Specialization |
|---|---|
| `common` | General-purpose worker for coordinating subtasks and mixed assignments |
| `config-global` | Scoped worker for modifying global agent settings in `config.toml` (`config.global`) |

Mixia supplies only `common` and `config-global` by default. Hosts and users define any
additional specialized worker presets under `$DATA_DIR/workers/<id>/`. Configured names
and stable folder IDs resolve to the same worker. The kernel uses the description to
select a worker. Its model and generation settings control inference. Selecting a preset
grants no permissions.

## 4. Task system

### 4.1 Task identity

Each kernel owns a root task. Each worker owns a descendant task. The unique task
identifier (`tid`) remains stable through execution and revision.

```ts
type Task = {
    tid: string;
    parent_tid?: string;
    kernel_tid: string;
    workspace_id: string;
    preset: string;
    prompt: string;
    context: ReadonlyArray<ContextItem>;
    abilities: ReadonlyArray<string>;
    status: TaskStatus;
    created_at: number;
};
```

### 4.2 Task lifecycle

```text
created → queued → running ⇄ waiting
                      │  ▲
                      ▼  └── revision
                   submitted
                      │
                      ▼
                   accepted

Active tasks may also fail or enter cancelling → cancelled.
```

| State | Meaning |
|---|---|
| `created` | Task record initialized |
| `queued` | Waiting for execution resources |
| `running` | Reasoning or executing |
| `waiting` | Waiting for messages, children, locks, or permissions |
| `submitted` | Deliverable awaiting parent validation |
| `accepted` | Parent approved the deliverable |
| `cancelling` | Runtime stopping active operations |
| `cancelled` | Execution terminated |
| `failed` | Execution ended unsuccessfully |

### 4.3 Deliverables

```ts
type Deliverable = {
    summary: string;
    artifacts: ReadonlyArray<string>;
    verification: ReadonlyArray<string>;
    remaining_issues: ReadonlyArray<string>;
};
```

A worker submits a structured report. The direct parent reviews it. Acceptance closes
the task. A revision request resumes the same task with additional instructions.
After failure, the parent decides whether to retry or replan. A kernel checks off a
to-do item only after validating its associated deliverable.

### 4.4 Recursive delegation

```text
Kernel
└── Build website
    ├── Design interface
    ├── Implement frontend
    │   ├── Implement navigation
    │   └── Implement dashboard
    └── Validate accessibility
```

Each parent validates its immediate children's work before submitting its own result.
The runtime prevents completion while children remain unresolved.

## 5. Syscalls

Syscalls are built-in runtime operations. Task relationships and runtime policy
govern access independently of ordinary ability packs.

### 5.1 Core syscalls

| Syscall | Purpose |
|---|---|
| `spawn` | Create and dispatch a child task |
| `kill` | Cancel a child task and its descendants |
| `wait` | Wait for one or more child tasks |
| `send` | Send a prompt to a parent or child |

#### spawn

```ts
spawn({
    preset: "common",
    prompt: "Implement the navigation component.",
    context: [
        {type: "file", path: "design/navigation.md"}
    ],
    abilities: [
        "fs.read.workspace",
        "fs.create.workspace",
        "fs.write.workspace"
    ]
});
```

Validate the preset and delegated abilities, assemble selected context, create an
independent conversation, register the child, and enqueue it. Return `{tid}` immediately.
The child uses its parent's workspace by default. The runtime exposes the tools
authorized by the selected grants.

#### kill

```ts
kill({tid: "..."});
```

Recursively cancel descendants, stop inference, interrupt cancellable tools, suppress
late results, release resources, and wake waiting parents. Cancellation completes only
after active operations stop safely.

#### wait

```ts
wait({tids: ["...", "..."], mode: "all"});
```

- `all` waits until every requested task produces a reviewable or terminal result.
- `any` returns when at least one requested task produces a result.

Return identifiers, statuses, deliverables, and applicable errors. Waiting is
event-driven and consumes no model inference while blocked.

#### send

```ts
send({tid: "...", prompt: "Please revise the navigation for mobile devices."});
```

Deliver prompts through per-task mailboxes. Parents can address direct children and
children can address their parent. Messages wake waiting recipients. A revision prompt
can resume a submitted task. Unrelated task trees cannot communicate through this call.

### 5.2 Completion and acceptance

Use the agent response protocol for submission and acceptance. A worker returns a
deliverable to finish its current run. A parent records acceptance in a structured
review response or requests revisions through `send`. Submission and acceptance are
distinct runtime events.
