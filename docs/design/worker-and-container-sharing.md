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
  state, handle live `model_switch` control pushes (compacting against the target
  model's context window before updating active `model` and `generation` and syncing
  `through`), and invoke the multi-model provider router directly. All non-context
  syscalls (`spawn`, `wait`, `send`, `kill`, `call`, `call-batch`, `batch`,
  `ability-*`, `knowledge-*`, `todo-*`, `view-*`) are validated and executed by the
  manager over private IPC.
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

## Docker sandbox containers (`mixia-sandbox`)

`mixia-daemon` always activates `mixia-sandbox` (configured under `[sandbox]` in
`daemon.toml`), associating **one hardened Docker container with each occupied worker
slot** (`worker:<slot>`) and **one strictly read-only workspace container with each
active kernel** (`kernel:<tid>`, allowing writable container-internal `/tmp` and
`/scratch` `tmpfs` while rejecting any non-empty `lock_scopes`). Every container mounts
the active project workspace at `/workspace` (read-only by default) and connects the
shared `global` workspace read-only at `/global` so reusable libraries and assets are
available across workspaces without relying on ephemeral container state. Bash, Python
and Node.js toolchains share the container lifecycle engine with independent image,
resource and network policies. The agent process and its credentials stay on the host
outside the container. Containers are reused only when the compatibility
fingerprint (owner, assignment, workspace, global root, mount epoch, toolchain, image,
network mode, resource caps and canonical `lock_scopes`) matches exactly;
otherwise the container is destroyed and recreated.

Before reclaiming a slot or releasing write locks after cancellation, revocation,
timeout or stray background descendants, the sandbox kills and removes the
container (revoking writable mounts). Failed teardown quarantines the affected
owner and write scopes until daemon reconciliation (`pre_spawn` or
`daemon.sandbox.reconcile`) confirms container removal. A worker executing a
non-parkable sandbox tool cannot cooperatively park until the execution and
teardown drain. See [execution policy](access.md#76-execution-environments).

### Sandbox RO ↔ RW switching benchmarks

Measured on 2026-12-21 against WSL2 (`Ubuntu-24.04`), Docker Engine `29.10.1`
(cgroup v2 with memory, swap and PID limits enabled) and `node:16-bullseye` using
hardened container flags (`--init`, `--read-only`, `--cap-drop=ALL`,
`--security-opt=no-new-privileges:true`, `--user 65532:65532`, `--network none`,
`--tmpfs /tmp`, `--tmpfs /scratch`).

| Mode / Architecture | Cold start | Warm reuse | Switch RO → RW | Swap RW(a) → RW(b) | Switch RW → RO |
|---|---|---|---|---|---|
| **Windows Node → `wsl.exe docker` CLI + recreate** (5 rounds) | `1097 ms` | `634 ms` | `1694 ms` | — | `1634 ms` |
| **Native WSL2 `docker` CLI + recreate** (5 rounds) | `424 ms` | `312 ms` | `1363 ms` | — | `1409 ms` |
| **`mixia-runtime` container (`socket` + `recreate`)** (10 rounds) | `252 ms` | `59.7 ms` | `392.3 ms` | `376.5 ms` | `384.7 ms` |
| **`mixia-runtime` container (`socket` + `rslave`)** (10 rounds) | `288 ms` | `58.8 ms` | **`62.7 ms`** (`56.8–70.3 ms`) | **`63.4 ms`** (`58.5–70.9 ms`) | **`61.8 ms`** (`56.9–72.5 ms`) |

- **Production speedup (`mixia-runtime` container):** Running `mixia-daemon` inside
  the persistent Linux `mixia-runtime` container (`transport = "auto"` → Unix socket
  `/var/run/docker.sock`, `mount_mode = "auto"` → Linux `rslave`) cuts RO ↔ RW
  switching from **`1694 ms` → `62.7 ms` (~27× faster)** vs. Windows→WSL2 CLI
  recreation, **~22× faster** vs. native Linux CLI recreation, and **~6.3× faster**
  vs. Docker-socket container recreation, adding only **~3–4 ms** over warm same-mode
  reuse while keeping the exact same sibling container and PID 1.
- **Pure host mount toggle:** `mount --bind` (RO → RW) averaged **`1.7 ms`**
  (`1.4–2.2 ms`) and `umount` (RW → RO) averaged **`1.8 ms`** (`1.5–2.0 ms`).
- **Verified `rslave` security invariants and caveats:**
  - Because Linux `MS_REMOUNT | MS_BIND | MS_RDONLY` does not propagate across
    shared peer groups, the sibling container's `/workspace` bind mount itself MUST
    set `ReadOnly: true` alongside `BindOptions.Propagation = "rslave"`. New `rw`
    submounts bound under `<dataDir>/.sandbox-mounts/<owner>/<scope>` then propagate
    into `/workspace/<scope>` as writable while `/workspace` and `WORKSPACE.md`
    remain kernel-enforced read-only regardless of file ownership.
  - A stray background process holding a working directory or open descriptor inside
    a writable scope causes `umount` to fail with `EBUSY` (`target is busy`) and
    raises `docker top` above the idle ceiling (`> 2`). `mixia-sandbox` retains
    `hasStrayDescendants` and falls back to container teardown + stage unmount on
    `EBUSY`, timeout or abort before releasing write locks.
  - `onSlotRelease(slot, 'idle')` unmounts writable scopes in place and keeps the
    warm container in read-only mode until `container_idle_ms` expires (destroying
    immediately if `umount` fails).
  - Live `rslave` mounts require host Linux `CAP_SYS_ADMIN` (plus an `rshared`
    volume mount when `mixia-daemon` runs inside Docker) and only switch
    `lock_scopes`; toolchain/image, network or resource-cap changes still recreate
    the container. With the default `sandbox.user = "auto"`, non-root POSIX hosts
    automatically run containers as the host's own unprivileged `uid:gid`, while
    root-hosted daemons (`mixia-runtime`) keep containers unprivileged at
    `65532:65532` and align writable `lock_scopes` ownership before execution.
