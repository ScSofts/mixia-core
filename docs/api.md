# Mixia local API v1

Build with `yarn build`. [Initialize the data directory](configuration.md) once, then
launch `node packages/mixia-cli/bin.js --path <directory> [workspace]` as a child
process. The positional workspace overrides `workspace` in `config.toml`. The server
creates the selected workspace if needed. Startup failures go to stderr and exit
nonzero. Use Node directly to keep package manager logs off stdout.

The process serves one trusted client over standard streams. The client can inspect
all workspaces, grant abilities and resume saved sessions in this home. Keep the
streams private. The process opens no network listener. Use a separate `MIXIA_HOME`
for each trust boundary.

## Messages

Send one UTF-8 JSON object per line on stdin. Read stdout continuously. Each line
contains a result, an error or an unsolicited runtime event. Newlines inside strings
must be escaped. There are no prompts, banners or slash commands.

- A request has a unique outstanding `id` (nonempty string or safe integer), a
  `method` and optional object `params`. The optional version `v` defaults to 1.
- Results and errors echo the request ID. A method without a return value yields
  `result: null`. Replies may arrive out of order. Events have no envelope ID.
- Invalid JSON, unusable IDs and duplicate outstanding IDs produce an error with
  `id: null`. The connection stays open. Use `error.code` for branching.
- Zod validates the envelope, method parameters, results and events. Unexpected
  request fields and incorrect parameter types return `INVALID`. A rejected
  request does not execute the method. Unsupported versions return `VERSION`.
- A failed task has status `failed` and an `error_code`. Private transcripts,
  prompts, tool inputs and raw task exceptions stay out of reports and events.
- Closing stdin cancels active kernels and drains pending requests before exit.
  Keep the connection open through the final task result.

## Example exchange

Send a request to start a fresh kernel. Each example below is one line.

```json
{"v":1,"id":"start","method":"kernel.start","params":{"prompt":"Summarize the project files.","abilities":["fs.read.workspace","fs.list.workspace"]}}
```

The server returns the kernel task ID immediately. The examples use shortened IDs.

```json
{"v":1,"type":"result","id":"start","result":{"tid":"K","workspace_id":"default"}}
```

Wait for completion using that ID. The server continues processing other requests.

```json
{"id":"finish","method":"task.wait","params":{"tid":"K"}}
```

An event addressed to `user` signals that the client needs to make a decision.

```json
{"v":1,"type":"event","event":{"type":"ability_requested","time":1797321600000,"tid":"K","kernel_tid":"K","target":"user","request_id":"R","abilities":["fs.read.global"]}}
```

Inspect the reason and exact abilities with `permission.list`. For this example
the project summary only needs local files, so the client denies the request.

```json
{"id":"decision","method":"permission.decide","params":{"request_id":"R","approve":false}}
```

A successful decision returns a separate acknowledgment. The original wait remains pending.

```json
{"v":1,"type":"result","id":"decision","result":null}
```

Using the same permission request ID again produces a structured error.

```json
{"v":1,"type":"error","id":"retry","error":{"code":"NOT_FOUND","message":"Unknown user request"}}
```

## Methods

Brackets indicate optional parameters. A workspace parameter defaults to the startup
workspace unless indicated. Each request selects its own target. Use the `tid` from
`kernel.start` or `session.resume` as the `kernel_tid` for a tree or report.

| Method | Parameters | Result or effect |
|---|---|---|
| `worker.list` | — | Effective worker presets with `id`, `name`, `description`, `model`, `skills` and `supported_abilities` |
| `kernel.start` | `prompt`, [`workspace_id`], [`abilities`] | New `tid` and `workspace_id` |
| `task.list` | [`kernel_tid`] | Tasks known to this process, optionally filtered by kernel |
| `task.report` | `kernel_tid` | Current or checkpointed task tree, deliverables and totals |
| `task.wait` | `tid` | Status and available deliverable or failure code when submitted or terminal |
| `task.cancel` | `tid` | Cancel a task and its descendants, waiting for operations to stop |
| `context.compact` | `tid`, [`target_tokens`] | Compact a task known to this process and return counts only |
| `history.delete` | `kernel_tid` | Permanently remove an inactive session, its checkpoint and all its task histories |
| `permission.list` | — | Pending requests addressed to the user, including reasons |
| `permission.decide` | `request_id`, `approve` | Approve or deny with a JSON boolean |
| `permission.grant`, `permission.revoke` | `tid`, `abilities` | Change task authority |
| `lock.list` | [`workspace_id`] | Locks across all workspaces or in one workspace |
| `session.list` | — | Checkpoint IDs, workspaces, creation times and statuses |
| `session.resume` | `tid`, `prompt`, [`abilities`] | Start a new kernel in the saved workspace using the prior kernel's context |
| `workspace.list` | — | Regular workspace IDs |
| `workspace.create` | `workspace_id` | Create an isolated workspace |
| `workspace.knowledge` | [`workspace_id`] | Shared `WORKSPACE.md` content and revision |
| `workspace.fork` | `destination`, [`workspace_id`] | Snapshot the workspace under a new ID |
| `workspace.merge` | `source`, [`workspace_id`], [`review`] | Merge a related source into the workspace and return changes and conflicts |
| `global.import` | `source`, `destination`, [`workspace_id`] | Copy a workspace path into global storage |
| `global.export` | `source`, `destination`, [`workspace_id`] | Copy a global path into the workspace |
| `global.recycle` | `path` | Recycle a global path and return its recovery key |
| `file.restore` | `key`, `path`, [`workspace_id`] | Restore in the original workspace, including `global` |

The worker list includes built-in and configured presets once each. Agents can use
either the worker name or ID in `spawn.preset`. Task reports keep the stable ID in
`preset`. See [worker configuration](configuration.md#workers-skills-and-abilities).

An omitted `abilities` array grants the kernel regular workspace filesystem operations.
An empty array grants no ability packs. Host grants can add missing authority along the
parent chain. Revocation affects the entire subtree. Resuming starts with fresh grants.

Compaction affects subsequent inference requests. The optional positive target is
a soft budget for the compressible history. Pinned instructions, assignments and
the latest exchange may require more space. The response includes estimated
`before_tokens`, `after_tokens`, `compressed_records` and `created_summaries`.
Compaction keeps the original records. Clients cannot read conversation content
through the JSON Lines API.

Deletion returns `BUSY` while any task is active. It also removes the in-memory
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
