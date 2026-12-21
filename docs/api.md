# Mixia local API (JSON-RPC 2.0)

From the repository root, set `DATA_DIR="$PWD/.mixia"` and [initialize the Mixia home](configuration.md) once with
`yarn daemon init --path "$DATA_DIR"` or `MIXIA_HOME="$DATA_DIR" npm run daemon -- init`.
For HTTP or WebSocket clients, start the [daemon](daemon.md) with
`yarn daemon run --path "$DATA_DIR"` or `MIXIA_HOME="$DATA_DIR" npm run daemon -- run`.
The foreground process prints its listener URL and token file path on stderr.
See [sample startup output](daemon.md#expected-command-output) and the
[authenticated workspace request](../README.md#how-to-use).

For stdio clients, stop any daemon using that home first. Launch `node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" [workspace]`
directly as a child process. The positional workspace overrides `workspace` in `config.toml`. The
server creates the selected workspace if needed. Startup failures go to stderr and exit
nonzero. Use Node directly to keep package manager logs off stdout.

The process serves one trusted client over standard streams. The client can inspect
all workspaces, grant abilities and resume saved sessions in this home. Keep the
streams private. The process opens no network listener. Use a separate `MIXIA_HOME`
for each trust boundary.

[`mixia-daemon`](daemon.md) hosts `mixia-core` directly by default and also supports
supervising `mixia-cli` as an external target over `mixia-rpc` stdio using `rpc.hello`,
`server.heartbeat`, `server.drain` and `session.resume`. Standalone trusted local
clients can also connect directly without running the daemon.

## Messages

Mixia speaks **JSON-RPC 2.0** framed as one UTF-8 JSON message per line (JSON Lines)
on stdin and stdout. Read stdout continuously. Each line contains a JSON-RPC 2.0
Response, Batch Response array or unsolicited Notification (`runtime.event`). Newlines
inside strings must be escaped. There are no prompts, banners or slash commands.

- A Request has `"jsonrpc": "2.0"`, a nonempty `method`, optional named `params`
  object (defaults to `{}`) and an `id` (string, safe integer or `null`).
- A Notification is a valid Request object without an `id` member. The server executes
  it and never sends a response (neither result nor error).
- Batch requests are JSON arrays of Request/Notification objects. An empty array `[]`
  returns a single `-32600` Invalid Request error. All-notification batches produce no
  output. Otherwise the server returns one JSON array containing all non-notification
  responses once they settle.
- Success responses carry `{"jsonrpc":"2.0","result":...,"id":...}`. Methods without a
  return payload yield `result: null`. Replies may arrive out of order.
- Unsolicited runtime events arrive as JSON-RPC 2.0 Notifications with
  `"method": "runtime.event"` and the validated event object in `params` (no `id`).
- Error responses carry `{"jsonrpc":"2.0","error":{"code":<int>,"message":"...","data":{"code":"..."}},"id":...}`.
  Standard integer codes follow JSON-RPC 2.0 (`-32700` parse error, `-32600` invalid
  request, `-32601` method not found, `-32602` invalid params, `-32603` internal error)
  and Mixia server errors use `-32000` through `-32010` alongside the symbolic
  `error.data.code`.
- Invalid JSON, unusable IDs and duplicate outstanding non-null IDs produce an error
  with `id: null`. The connection stays open.
- Zod validates every request envelope, method parameter object, response and event
  notification. Unexpected request fields and incorrect parameter types are rejected
  before execution.
- A failed task has status `failed` and an `error_code`. Private transcripts,
  prompts, tool inputs and raw task exceptions stay out of reports and notifications.
- Closing stdin cancels active kernels and drains pending requests before exit.
  Keep the connection open through the final task result.

## Error codes

| JSON-RPC `error.code` | `error.data.code` | Meaning |
|---|---|---|
| `-32700` | `PARSE_ERROR` | Invalid JSON on stdin |
| `-32600` | `INVALID_REQUEST` | Malformed JSON-RPC 2.0 envelope, unsupported `jsonrpc` version, invalid `id` or empty batch |
| `-32601` | `UNKNOWN_METHOD` | Unregistered method name |
| `-32602` | `INVALID` | Invalid or positional method parameters |
| `-32603` | `INTERNAL` | Unexpected internal failure |
| `-32000` | `CONFIG` / `PROVIDER` / `SANDBOX_DOCKER` / `SANDBOX_MOUNT` / other | Generic runtime or sandbox error |
| `-32001` | `NOT_FOUND` | Missing task, session, permission request or resource |
| `-32002` | `DENIED` | Insufficient permission or ownership violation |
| `-32003` | `CONFLICT` | Optimistic revision conflict |
| `-32004` | `BUSY` | Session or kernel still active |
| `-32005` | `LOCKED` | Workspace or file lock held |
| `-32006` | `LIMIT` | Depth, concurrency, round, budget or context limit reached |
| `-32007` | `TIMEOUT` | Operation timed out |
| `-32008` | `CANCELLED` | Operation cancelled |
| `-32009` | `PATH` | Invalid or restricted path |
| `-32010` | `DUPLICATE_ID` | Non-null request ID already in use by a pending call (`id: null`) |

## Example exchange

Check liveness with `server.heartbeat` (each example below is one line):

```json
{"jsonrpc":"2.0","id":"hb-1","method":"server.heartbeat"}
```

```json
{"jsonrpc":"2.0","result":{"status":"ok","time":1797321600000,"uptime_ms":125,"active_tasks":0,"pending_permissions":0},"id":"hb-1"}
```

Send a request to start a fresh kernel. The examples below use shortened IDs.

```json
{"jsonrpc":"2.0","id":"start","method":"kernel.start","params":{"prompt":"Summarize the project files.","abilities":["fs.read.workspace","fs.list.workspace"]}}
```

The server returns the kernel task ID immediately.

```json
{"jsonrpc":"2.0","result":{"tid":"K","workspace_id":"default"},"id":"start"}
```

Wait for completion using that ID. The server continues processing other requests,
including `server.heartbeat` and permission decisions.

```json
{"jsonrpc":"2.0","id":"finish","method":"task.wait","params":{"tid":"K"}}
```

A `runtime.event` notification addressed to `user` signals that the client needs to make
a decision.

```json
{"jsonrpc":"2.0","method":"runtime.event","params":{"type":"ability_requested","time":1797321600000,"tid":"K","kernel_tid":"K","target":"user","request_id":"R","abilities":["fs.read.global"]}}
```

Inspect the reason and exact abilities with `permission.request.list`. For this example
the project summary only needs local files, so the client denies the request.

```json
{"jsonrpc":"2.0","id":"decision","method":"permission.request.decide","params":{"request_id":"R","approve":false}}
```

A successful decision returns a separate acknowledgment. The original wait remains pending.

```json
{"jsonrpc":"2.0","result":null,"id":"decision"}
```

Using the same permission request ID again produces a structured JSON-RPC 2.0 error.

```json
{"jsonrpc":"2.0","error":{"code":-32001,"message":"Unknown user request","data":{"code":"NOT_FOUND"}},"id":"retry"}
```

## Methods

Brackets indicate optional parameters. A workspace parameter defaults to the startup
workspace unless indicated. Each request selects its own target. Use the `tid` from
`kernel.start` or `session.resume` as the `kernel_tid` for a tree or report.

| Method | Parameters | Result or effect |
|---|---|---|
| `server.heartbeat` | — | Operational health snapshot: `status` (`"ok"`), `time`, `uptime_ms`, `active_tasks` and `pending_permissions` |
| `server.drain` | `[timeout_ms]` | Reject new starts, wait up to `timeout_ms` for active kernels, cancel leftovers and exit cleanly (`{ drained, cancelled_kernels }`) |
| `rpc.hello` | `RpcCapabilities` | Optional `mixia-rpc` capability negotiation (`protocol`, `bidirectional`, `cancel`, `drain`, limits) |
| `worker.preset.list` | — | Effective worker presets with `id`, `name`, `description`, `model`, `skills` and `supported_abilities` |
| `worker.pool.status` | — | Shared pool snapshot with `maximum`, `allocated` and `busy` counts |
| `worker.pool.resize` | `maximum` (positive integer) | Set the runtime worker pool maximum and return the updated pool snapshot |
| `model.list` | — | Current `default_model` and non-sensitive configured model profiles (`id`, `model`, `context_window`, `reserve_tokens`, `reasoning_effort`, `generation`) |
| `model.switch` | `[tid]`, `[model]`, `[reasoning_effort]` | Switch the runtime default (when `tid` is omitted) or live-switch an active task's model and/or reasoning effort; compacts against the target model's context window before switching models |
| `kernel.start` | `prompt`, [`workspace_id`], [`abilities`], [`model`], [`reasoning_effort`] | New `tid` and `workspace_id` |
| `task.list` | [`kernel_tid`] | Tasks known to this process, optionally filtered by kernel |
| `task.report` | `kernel_tid` | Current or checkpointed task tree, deliverables and totals |
| `task.wait` | `tid` | Status and available deliverable or failure code when submitted or terminal |
| `task.cancel` | `tid` | Cancel a task and its descendants, waiting for operations to stop |
| `context.compact` | `tid`, [`target_tokens`] | Compact a task known to this process and return counts only |
| `history.delete` | `kernel_tid` | Permanently remove an inactive session, its checkpoint and all its task histories |
| `permission.request.list` | — | Pending permission requests addressed to the user, including reasons |
| `permission.request.decide` | `request_id`, `approve` | Approve or deny a pending permission request with a JSON boolean |
| `permission.grant`, `permission.revoke` | `tid`, `abilities` | Change task authority |
| `lock.list` | [`workspace_id`] | Active write locks across all workspaces or in one workspace |
| `session.list` | — | Checkpoint IDs, workspaces, creation times and statuses |
| `session.resume` | `tid`, `prompt`, [`abilities`], [`model`], [`reasoning_effort`] | Start a new kernel in the saved workspace using the prior kernel's context |
| `workspace.list` | — | Regular workspace IDs |
| `workspace.create` | `workspace_id` | Create an isolated workspace |
| `workspace.knowledge.read` | [`workspace_id`] | Shared `WORKSPACE.md` content and revision |
| `workspace.fork` | `destination`, [`workspace_id`] | Snapshot the workspace under a new ID |
| `workspace.merge` | `source`, [`workspace_id`], [`review`] | Merge a related source into the workspace and return changes and conflicts |
| `global.import` | `source`, `destination`, [`workspace_id`] | Copy a workspace path into global storage |
| `global.export` | `source`, `destination`, [`workspace_id`] | Copy a global path into the workspace |
| `global.recycle` | `path` | Recycle a global path and return its recovery key |
| `file.restore` | `key`, `path`, [`workspace_id`] | Restore in the original workspace, including `global` |

Workspace I/O is asynchronous. Wait for a successful response before issuing a
dependent request. Notifications have no completion reply. Independent operations
can finish out of order. A fork or merge requires exclusive use of the affected
trees while it runs. Other operations on those trees can return `LOCKED`.

Host transfers, recycle, restore and merge reserve their write targets automatically.
On `LOCKED` (`-32005`), no changes are applied. Wait for the owner or cancel its task
before retrying. See [file locking](design/access.md#10-file-locking).

`server.heartbeat` returns lightweight operational metadata only and never blocks on
pending `task.wait` calls, allowing clients to monitor connection liveness, server
uptime, active task count and pending user approvals at any time.

The pool excludes kernel processes. Allocated slots include idle and draining
assignments. Busy slots are making agent decisions. Shrinking allows current
turns to finish, so allocated can temporarily exceed maximum. The change lasts
until restart. Agent process failure codes include `AGENT_EXIT`, `AGENT_PROTOCOL`,
`AGENT_FAILED` and `TIMEOUT`. The runtime does not replay interrupted turns.

The worker list includes built-in and configured presets once each. Agents can use
either the worker name or ID in `spawn.preset`. Task reports keep the stable ID in
`preset`. See [worker configuration](configuration.md#workers-skills-and-abilities).

An omitted `abilities` array grants the kernel regular workspace filesystem operations
plus read-only access to the shared `global` workspace (`fs.read.global`, `fs.list.global`,
`fs.stat.global`). An empty array grants no ability packs. Host grants can add missing
authority along the parent chain. Revocation affects the entire subtree. Resuming starts
with fresh grants.

Compaction affects subsequent inference requests. The optional positive target is
a soft budget for the compressible history. Pinned instructions, assignments and
the latest exchange may require more space. The response includes estimated
`before_tokens`, `after_tokens`, `compressed_records` and `created_summaries`.
Compaction keeps the original records. Clients cannot read conversation content
through the API.

`model.list` returns the active `default_model` and non-sensitive model profiles
(never including `api_key` or endpoint URLs). `model.switch` requires at least one
of `model` or `reasoning_effort` (`"none"`, `"minimal"`, `"low"`, `"medium"`,
`"high"`, `"xhigh"`). When `tid` is omitted, it updates the runtime default for
future tasks until restart (`compacted: false`). When `tid` targets a non-terminal
task, switching to a different model automatically compacts the task's live
conversation against the target model's context window **before** applying the
switch (`compacted: true` with `compaction` counts); if instructions and mandatory
messages exceed the target window, the call rejects with `LIMIT` (`-32006`) and
leaves the task running on its previous model. Effort-only switches (`model`
unchanged or omitted) update `reasoning_effort` immediately without compaction
(`compacted: false`). Both take effect on the task's next inference turn.

Deletion returns `BUSY` (`-32004`) while any task is active. It also removes the in-memory
task tree. It leaves workspace files and independent sessions intact, including
copies of earlier messages already carried forward by `session.resume`.
The agent tool of the same name requires an explicit `history.delete` grant.

Task reports contain `kernel_tid`, `workspace_id`, `status`, `totals` and a flat
`tasks` array. Join `parent_tid` to `tid` to reconstruct the tree. Totals include task
count, tokens and estimated cost at configured rates. The client chooses how to
display or persist the data.

Workspace IDs use lowercase ASCII letters, numbers, underscores and hyphens and start
with a letter or number. File paths are slash-separated, relative and case-sensitive.
A conflicting merge applies no changes. To approve a source-only knowledge change,
inspect both documents first and pass their revisions as
`"review":{"source":"...","destination":"..."}`.
