# Shared worker pool and process ownership

The local CLI has one coordinator, one Node child process per active kernel and
one Node child process per occupied worker slot. Kernels share a pool across
workspaces. A process serves one assignment only. No assistant messages, grants
or open provider connections pass from one task to another.

```text
JSON Lines client
    |
Local coordinator (mixia-core + mixia-cli)
    |-- kernel A process
    |-- kernel B process
    |-- worker slot 0 -> A's reviewer process
    |-- worker slot 1 -> B's programmer process
    +-- ready queues, permissions, task trees, storage and shared locks
```

## Responsibilities and failure boundaries

- The coordinator assembles the authorized conversation view, validates agent
  decisions, accounts for usage, dispatches syscalls and runs trusted packs.
  It owns all task state, so cancellation and permission decisions work even
  when every worker is busy.
- Each child runs its own model adapter and decision loop. Its first private
  IPC request binds a task ID, kernel ID, assignment ID and the selected
  endpoint's settings. It receives model-facing messages and tool definitions.
  It cannot select another task as the caller of a syscall.
- Every turn has a new correlation ID. Each direction allows one JSON payload
  of up to 16 MiB per turn. Child stdio is disconnected from client JSON Lines.
  Agent exit, invalid replies and deadline expiry fail the affected task.
  Core cancels descendants, drains operations and releases locks. An unrelated
  kernel keeps running. Interrupted work is never replayed automatically.
- Trusted hosts can supply `agentFactory: processAgents(module, settings, ms)`.
  The entry module calls `serveAgent` with a trusted model factory. Existing
  embedded executor and provider callbacks run in their host process.
  Call `await runtime.close()` to reject new starts, cancel all kernel trees
  and wait for agent shutdown. Repeated calls share the same shutdown promise.
  Custom agents must stop execution before their close promise settles, even
  on cleanup errors. A failed close releases capacity and fails the live owner.
- The CLI validates serializable provider settings before accepting tasks.
  Trusted agents inherit Windows system paths, `NODE_EXTRA_CA_CERTS`,
  `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_USE_ENV_PROXY` and upper- or lowercase
  `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`. Proxy URLs may carry credentials.
- Forking isolates ordinary child crashes and event-loop hangs. It does not
  sandbox hostile code or protect against coordinator faults, failing native
  code in a trusted host pack, machine-wide memory pressure or host shutdown.
  Coordinator supervision and restart remain open in [issue #1](https://github.com/ScSofts/mixia-core/issues/1).

## Scheduling

Core chooses runnable kernel families in rotation. A turn needs both global and
per-model inference capacity. A worker also needs a free slot. A saturated
model does not block eligible work on other models. The `active` limit bounds
logical tasks per family separately. Kernels use dedicated processes outside
the worker cap and still consume inference capacity.
Worker admissions rotate independently across eligible families so a kernel
turn during process shutdown cannot take its family's place in the worker queue.

The pool starts empty, grows on demand up to `limits.workers` and retires idle
assignments after `workerIdleMs`. Use [worker.pool and worker.resize](../api.md)
to inspect or change the live maximum. Shrinking drains excess busy slots at
turn boundaries regardless of slot number. New turns, including warm reuses,
wait until the busy count drops below the new maximum. Idle agents can retire
in parallel for queued turns within the global and per-model limits.
Reassignment waits for the old process to close before starting
a fresh one. Core ignores late exit notifications from retired assignments.

A worker releases its turn before any syscall. An idle process can stay warm
for the same task or be reclaimed immediately for another. A parent waiting
for a child can therefore give up the only worker. After the child submits,
the parent continues with its original task ID, history and mailbox, possibly
in another process. A submitted worker releases its process before review.
A revision preserves its task ID and obtains a new assignment.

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
