# Shared worker pool and process ownership

`mixia-daemon` directly hosts `mixia-core` (and standalone `mixia-cli` uses the same
direct host wiring for stdio clients) to manage one dedicated Node child process per
active kernel (`kernel.js`) and a bounded pool of reusable worker child processes
(`worker.js`). Kernels share the worker pool across workspaces. Each kernel or worker
process runs its own agent loop and manages its own conversation state. When a task is
assigned to an idle worker process, the manager replaces the worker's context and
ability permissions before running inference, and the worker wipes its state before
returning to idle.

```text
HTTP / WebSocket / stdio client
    |
Direct manager (mixia-daemon + mixia-core, or standalone mixia-cli)
    |-- kernel A process (kernel.js — own loop & conversation state)
    |-- kernel B process (kernel.js — own loop & conversation state)
    |-- worker slot 0 (worker.js — reusable, context & abilities replaced per task)
    |-- worker slot 1 (worker.js — reusable, context & abilities replaced per task)
    +-- admission queues, permission enforcement, task trees, storage and shared locks
```

## Responsibilities and failure boundaries

- The direct manager enforces task ownership, ability checks, path isolation, write
  locks, budgets, turn admission and trusted pack execution. It also persists durable
  journals and checkpoints from incremental deltas synced by child processes, so
  cancellation, permission decisions and recovery stay authoritative even when every
  worker is busy.
- Dedicated kernel processes (`serveKernel` / `kernel.ts`) and reusable worker
  processes (`serveWorker` / `worker.ts`) each run their own agent loop, assemble
  prompts, run compaction and local `context-*` recall over their own conversation
  state, and invoke model adapters directly. All non-context syscalls (`spawn`,
  `wait`, `send`, `kill`, `call`, `call-batch`, `batch`, `ability-*`, `knowledge-*`,
  `todo-*`, `view-*`) are validated and executed by the manager over private IPC.
- When an idle worker process receives an assignment, it replaces its conversation
  context, preset, model and ability permissions completely before running inference.
  When it completes, yields or cooperatively parks on a blocking syscall (`wait`,
  `ability-require`, or slot contention), it returns its conversation delta and wipes
  all private context and permissions before becoming idle again.
- Every IPC payload is bounded to 16 MiB and strictly validated. Child stdio is
  disconnected from client JSON Lines. Unexpected exit, invalid replies and turn
  deadline expiry (`agentMs`) kill the affected process and fail only its task. Core
  cancels descendants, drains operations and releases locks while unrelated kernels
  keep running. Dead idle workers are silently removed and replaced on demand.
- Trusted hosts configure separate entries with
  `processAgents({ kernel, worker, settings, deadlineMs })`. Kernel modules call
  `serveKernel` and worker modules call `serveWorker`. Existing embedded `executor`
  and `provider` callbacks remain available for in-process testing and embedding.
  Call `await runtime.close()` to reject new starts, cancel all kernel trees and shut
  down all idle worker processes. Repeated calls share the same shutdown promise.
- Trusted child processes inherit Windows system paths, `NODE_EXTRA_CA_CERTS`,
  `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_USE_ENV_PROXY` and upper- or lowercase
  `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`. Proxy URLs may carry credentials.
- Forking isolates ordinary child crashes and event-loop hangs. It does not sandbox
  hostile code or protect against host-pack faults or machine-wide memory pressure.

## Scheduling

Core rotates worker admission fairly across waiting kernel families and enforces
global (`limits.concurrency`) and per-model (`limits.perModel`) inference turn limits
independently. Kernels run in dedicated `kernel.js` processes outside the worker cap
and still share global/per-model inference capacity.

The worker pool starts empty, grows on demand up to `limits.workers`, reuses idle
worker processes by replacing their context and ability permissions, and retires idle
worker processes after `workerIdleMs`. Use [worker.pool.status and worker.pool.resize](../api.md)
to inspect or change the live maximum, and `daemon.status` to inspect live managed
kernel and worker process PIDs. Shrinking immediately closes excess idle workers and
retires busy excess workers at turn or park boundaries without cancelling active turns.

When a worker invokes a blocking syscall (`wait`, `ability-require`) or holds a slot
while another worker task is queued, the manager cooperatively parks the worker: the
worker syncs its conversation delta and pending calls, wipes its local state and
returns to idle so another task can immediately reuse that same worker process. Once
the detached syscall finishes, the original task resumes on any idle worker process
with its restored conversation and updated ability permissions. Revisions (`send`)
preserve the worker's `tid` and restore its conversation onto an idle worker process.

## Blocking dependencies

Child joins, agent approvals and explicit lock acquisition share a wait-for
graph. Each task executes one syscall at a time. Reject a new wait with
`DEADLOCK` if no dependency path can make progress. For example, a parent
waiting for a child cannot also be the only way that child can obtain a lock.
The failing operation receives a coded error so the agent can change its plan.
No lock is silently stolen. An ordinary multi-target mutation still reserves its
whole write set immediately or fails with `LOCKED`.

For an all-child join every pending child must be able to finish. For an
any-child join one independent child is enough. Approval mail interrupts a
child join before registering the requester's edge to the approving agent.
External user decisions have no task owner. These checks cover runtime-visible
dependencies and cannot infer waits inside arbitrary tools or remote services.

## Planned containers

Associate **one runtime container with each worker slot** when the sandbox is
introduced. Several commands can use the same approved toolchain, such as
Bash, Node.js and Python. Keep the agent process and its credentials outside
the sandbox. Rebuild the environment on reassignment or incompatible policy
changes. Preserve authorized artifacts in the workspace and treat scratch
state as disposable.

Before reclaiming a slot, stop all command descendants and remove writable
mounts before releasing write locks. Quarantine uncertain cleanup until daemon
reconciliation. A worker that still owns a live execution cannot park until
that execution has drained. Long-running services need separate admission
limits. See [execution policy](access.md#76-planned-execution-environments)
and [issue #2](https://github.com/ScSofts/mixia-core/issues/2).
