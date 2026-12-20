# Agents, tasks and syscalls

[Implementation plan](../plan.md)

## 1. Vision

Mixia (`mixia-core`) is a headless agent backend inspired by operating system design. It coordinates
autonomous agents through a small set of syscalls, hierarchical permissions, shared
workspaces, and asynchronous task scheduling. Clients own interaction and rendering.
Mixia supplies structured results, permission requests and runtime events over local
JSON-RPC 2.0 stdio streams.

Network-facing Web APIs, persistent process supervision, and `mixia-core` version
management belong to the planned **`mixia-daemon`** companion project. Today a
trusted local client can use the stdio API directly.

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

The local coordinator runs trusted tools and supervises separate Node.js kernel
and worker processes. See [worker scheduling](worker-and-container-sharing.md).
The target architecture adds a daemon above the coordinator and execution adapters.

```text
Clients
   |
mixia-daemon  <---- bidirectional stdio RPC ---->  mixia-core
   |                                               |-- kernels and workers
   |-- mixia-sandbox                               |-- scheduler and syscalls
   |     |-- Bash                                  |-- abilities and write locks
   |     |-- Python                                |-- trusted built-in packs
   |     +-- Node.js                               +-- model and history services
   +-- mixia-host (explicitly privileged)
```

Core owns task identity, authorization, scope reservation and cancellation decisions.
Typed execution adapters report results and confirm cleanup. The daemon owns
processes, credentials, mounts, resource limits and lifecycle monitoring. It validates
privileged requests independently. The [execution design](access.md#76-planned-execution-environments)
defines which tasks can share resources. Host-native tools require separate grants
and a trusted broker with argument checks, deadlines and audit records.

### 2.1 Process model and crash recovery

Keep the existing JSON-RPC 2.0 JSON Lines client interface. A planned `mixia-rpc`
transport will support negotiated bidirectional calls, concurrent requests,
out-of-order responses, notifications, deadlines, cancellation, message and queue
limits, and stream backpressure. Reserve stdout for protocol traffic and send
diagnostics to stderr. Keep `server.heartbeat` independent of pending calls.

The separate daemon will monitor startup, process exit, broken pipes and missed
heartbeats. Drain before restart or upgrade, with a deadline for forced shutdown.
Reconcile external executions and mounts before resuming persisted sessions through
`session.resume`. Rebuild a fresh task tree, reauthorize access and inspect workspace
state before retrying. Never replay interrupted side effects automatically.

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
| `call` | Invoke one granted ability tool |
| `call-batch` | Invoke up to 20 ability tools in order in one inference |
| `batch` | Execute up to 20 syscalls in order |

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
The child always inherits its parent's workspace. The runtime exposes the tools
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

#### call and call-batch

Only registered syscalls appear as model tools. The private `ability_tools` list
supplies names, descriptions and argument schemas filtered by preset and grants.
Pass one entry to `call`, or several entries to `call-batch` in one inference.

```json
{
  "calls": [
    { "name": "fs.read", "args": { "workspace": "current", "path": "README.md" } },
    { "name": "fs.read", "args": { "workspace": "current", "path": "LICENSE" } }
  ]
}
```

Each entry resolves only against the pack catalog and rechecks live permissions.
Both batch forms share ordering, error handling, grant tracking and result limits.
Runtime API methods such as `workspace.create` are unavailable to agents.

#### batch

```json
{
  "calls": [
    { "name": "view-read", "args": { "call_id": "<call_id>", "line": 1, "max_lines": 1 } },
    { "name": "view-read", "args": { "call_id": "<call_id>", "line": 350, "max_lines": 1 } }
  ]
}
```

Execute an ordered array of up to 20 syscalls inside a single tool call—for
example, reading the start line and the finish line of a file view in one turn. Each
sub-call runs through normal validation, authorization, locking and view limiting under
its own runtime-issued `call_id`. By default (`stop_on_error: true`), a failing step
halts remaining steps and marks them skipped; pass `stop_on_error: false` to run all
steps independently. Nested `batch` or `call-batch` calls and `context-read` are rejected inside a
batch. The outer batch history record inherits the union of all sub-call grants.

### 5.2 Completion and acceptance

Use the agent response protocol for submission and acceptance. A worker returns a
deliverable to finish its current run. A parent records acceptance in a structured
review response or requests revisions through `send`. Submission and acceptance are
distinct runtime events.
