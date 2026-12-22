# Context, scheduling and models

[Implementation plan](../plan.md)

## 11. Context and communication

### 11.1 Context isolation

Each agent owns an independent context window. The runtime assembles role- and
environment-specific system instructions separately for kernels and workers—covering
only agent structure, workspace/global environment, permanent package placement
(local or `global` workspace, never inside ephemeral containers), and available
syscalls/tools—while `SOUL.md` owns personality and communication style. Assemble a
worker's initial context in this order:

1. Role- and environment-specific runtime system prompt (structure, workspaces, tools).
2. Worker `SOUL.md` persona and style instructions.
3. Selected skills.
4. Runtime identity, effective abilities, tools, and visible worker catalog.
5. Explicitly supplied context.
6. Assigned task prompt.

Never automatically inherit the parent's complete conversation.

### 11.2 Context items

```ts
type ContextItem =
    | {type: "text"; content: string}
    | {type: "file"; path: string}
    | {type: "artifact"; id: string};
```

File and artifact references remain subject to authorization. A parent can supply
relevant excerpts directly as text.

### 11.3 Message delivery

Each task has an ordered mailbox. Messages include sender and recipient identifiers,
content, a message identifier, and a delivery timestamp. Incorporate messages at safe
inference boundaries and wake waiting recipients immediately. Preserve mailbox order
and prevent late messages from reviving terminal tasks.

## 12. Scheduling and runtime

### 12.1 Scheduling

The daemon and CLI isolate kernel and worker decisions in separate Node.js processes.
The [shared worker pool](worker-and-container-sharing.md) rotates across ready
kernel families. The asynchronous scheduler manages pending tasks, concurrent
inference, provider limits, worker availability, tool execution, permission requests, lock
contention, cancellation, and parent notifications. Waiting tasks release inference
capacity.

Task cancellation propagates via `AbortSignal`. Drain active operations and child
tasks before releasing task locks. With persistence enabled, private journals and
checkpoints support `session.resume`. The [daemon supervision protocol](agents.md#21-process-model-and-crash-recovery)
extends cancellation, sandbox teardown and recovery across managed processes.

### 12.2 Runtime limits

The host configures maximum task depth, concurrent workers, active tasks per kernel,
inference rounds per task, token or monetary budgets, tool duration, and lock wait
duration. Children inherit applicable resource constraints.

### 12.3 Runtime events

Expose an asynchronous event stream for interfaces and observability. Publish
operational information and deliverables while preserving private model context.

```text
task_created       task_started       task_waiting
task_submitted     task_accepted      task_cancelled     task_failed
message_sent       message_received
ability_requested  ability_granted    ability_denied     ability_revoked
tool_started       tool_completed     tool_failed
lock_acquired      lock_released
workspace_forked   workspace_merged   workspace_conflict
```

## 13. Model and skill abstraction

### Model

Each inference request receives the resolved model ID, messages, available tool
definitions, layered generation configuration (including optional `reasoning_effort`
from `"none"` through `"xhigh"`), and a cancellation signal. The model returns an
assistant response and structured tool-call intentions. The runtime controls execution,
permissions, scheduling, and subsequent inference while isolating provider wire formats
inside adapters (`openai-responses` sends `reasoning: { effort }`; `openai-completions`
sends `reasoning_effort`).

Hosts may configure multiple named profiles under `[models.<id>]` with independent
wire model IDs, provider connections, `context_window` / `reserve_tokens` budgets, and
`reasoning_effort` defaults. Clients inspect non-sensitive profiles via `model.list`
and switch either the runtime default or an active running task via `model.switch`,
which automatically compacts the task's conversation against the target model's context
window before applying a model change.

### Skill

```ts
type Skill = {
    id: string;
    description: string;
    instructions: string;
    required_abilities: ReadonlyArray<string>;
};
```

Skills provide specialized knowledge and procedural instructions. Declaring required
abilities never grants them automatically.

| Concept | Meaning |
|---|---|
| Model | Reasoning capability |
| Skill | Specialized knowledge |
| Ability | Authorized operation |
| Tool | Executable operation |
| Preset | Worker configuration |
| Task | Assigned objective |
| Context | Relevant information |
| Workspace | Shared filesystem environment |
| Syscall | Runtime orchestration primitive |
