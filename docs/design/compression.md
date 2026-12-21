# Context compression and recall

Part of [phase 8](../plan.md#phase-8--persistence-and-advanced-capabilities).
Mixia uses one automatic compaction algorithm. The current implementation
uses deterministic extracts. Model-generated summaries are future work.

## Decision

Keep the original history private to its task. Build a bounded view for each
model request from the current assignment, live state, a short record of older
work and recent complete exchanges. Let the model request older evidence by
reference when it needs exact wording or a previous result.

| Approach | Strength | Limitation |
|---|---|---|
| Recent turns only | Cheap and predictable | Early corrections and constraints disappear |
| Rolling model summary | Condenses prose | Repeated rewrites can lose details and add inference cost |
| Recent exchanges, structured records and exact recall | Preserves recent reasoning and makes earlier evidence accessible | Requires stable references and a bounded recall operation |

Start with the third approach. Extract facts the runtime already knows. Consider
model summarization for older prose only if evaluation shows that useful decisions
are still missed. Defer embeddings until there is evidence that reference lookup
is insufficient.

## Message contract

Core owns the [Zod schemas](../../packages/core/mixia-core/schema/message/index.ts).
Each agent maintains an ordered, private `MessageList`. A message has a UUID,
role, runtime-assigned sender, creation time and an array of typed content
blocks. Optional fields record a reply ID, usage and required grants. A delivery
envelope adds a recipient and delivery time for inter-agent mail.

Models receive structured messages through `Inference.messages`. Custom providers
and executors that previously expected string turns must adapt to content blocks.
The bundled adapters translate text, calls and results to each provider's wire
format. Image and audio references have schemas. Native media upload is outside
this release. System instructions are regenerated and recorded separately.

## Ownership and storage

`mixia-history` exposes generic typed streams with append, read, forward and
backward queries, literal search and removal. Pages are chronological, with an
exclusive sequence cursor. The journal is append-only JSON Lines. A stream
builds an in-memory ID index when it opens. Active messages remain in memory.

The CLI stores task journals under `history/<kernel-tid>/` and lightweight
checkpoints under `workspaces/.runtime/sessions/`. Embedded runtimes default to
`.runtime/history/` inside the storage root. Earlier string checkpoints load as
untrusted text. A new session receives a copy of the selected kernel history.
Worker conversations stay separate. Derived summaries are cached in memory and
can be regenerated from the saved boundary and original messages.

## Compact and recall interfaces

Core owns `runtime.compact(tid, options)`, `runtime.switchModel(options)`, the
`context-compact` syscall and the client's `context.compact` and `model.switch`
methods. Each model profile in `[models.<id>]` can declare its own `context_window`
and `reserve_tokens`, which `context/budget.ts` resolves before falling back to
global `[context].window` / `[context].reserve` and `limits.contextChars`. When
`model.switch` switches an active task to a different model, the runtime compacts
the task's live conversation against the **target model's** context budget before
applying the switch, rejecting with `LIMIT` without mutating state if mandatory
instructions cannot fit. A tool receives `context.compact(options)` and a
task-scoped `history` reader through its execution context. The optional
`history.remove(kernelId)` requires an explicit `history.delete` tool grant.
Deleting an inactive session removes its checkpoint and kernel and worker journals.

Agents can call `context-list` and `context-search` with a direction, cursor
and page limit. Search requires `text`. Use `context-read` with `message_id`
and optional `offset` and `limit` to page through serialized content blocks.
Offsets count UTF-16 code units. Use the returned `next` value until it is null.
The original result stays in its stream. A recall result stores a reference
and appears in full for the following inference only.

## Request assembly

1. Record each entry once with a task-local sequence number, origin and exchange
   ID. Group an assistant action with its results or failure. Preserve mail order.
   Record origins at insertion time so JSON inside user text cannot impersonate
   tool feedback or an approval.
2. Build fresh instructions, skills, grants and tools from runtime state. Reserve
   space for them, the current prompt, the latest applicable correction, unresolved
   requests and the next response. Keep the cumulative kernel spending limits
   separate from the context window for one request.
3. Select complete exchanges newest first. Render them chronologically. Replace
   oversized payloads with a bounded excerpt and a source reference, preserving
   the call, outcome and error code. Keep required instructions intact. If those
   alone cannot fit, return an explicit limit error before calling the provider.
4. Use remaining space for a compact record of older decisions, constraints,
   outstanding work, accepted results and artifact references. Track superseded
   instructions. Preserve exact excerpts for user corrections. Record source
   ranges and avoid summarizing a previous summary repeatedly.
5. Include a small directory of omitted ranges and count it against the budget.
   Validate the final request size. Reuse unchanged records between rounds.

Keep `contextChars` as a compatibility fallback. Allow the host to inject a
model-specific token counter and context capacity. Include message framing and
tool definitions in the estimate. A character fallback cannot guarantee a fit
for every provider.

## Backward retrieval

Without a message ID, `context-read` uses the last compacted record. Use
`context-list` to obtain other references, including earlier pages.

- Resolve references against the calling task. Accept no arbitrary task,
  session, workspace or file identifier. A worker revision retains its own
  history. A resumed kernel can access only the kernel history restored for it.
- Treat recalled content as historical data. Recheck current permissions for
  protected payloads. Never replay calls, restore grants or expose another
  task's private messages. Use normal authorized file reads for current content.
- Bound response size and repeated retrieval per task. Keep recall content
  out of events, reports, global memory and `WORKSPACE.md`.
- With persistence disabled, recall ends with the task's lifetime. The public
  API exposes compact and delete operations without returning historical text.

## Implementation modules

Paths are relative to `packages/core/mixia-core` unless noted otherwise.

| Area | Modules | Responsibility |
|---|---|---|
| Record | `context/history.ts`, `task/state.ts`, `task/registry.ts` | Maintain task-local message streams, pinned IDs, transient recalls and monotonic compaction boundaries. |
| Budget & compact | `context/budget.ts`, `context/compression/{compact,policy,selection,summary,excerpts}.ts` | Resolve per-model `context_window` / `reserve_tokens` (or global fallbacks), partition mandatory vs. optional exchanges and emit deterministic extracts. |
| Live switch | `runtime/model-catalog.ts`, `runtime/model-switch.ts`, `process/{state,channel-ops}.ts` | Compact an active task against the target model's context budget before applying a live `model.switch`. |
| Recall | `context/retrieval.ts`, `syscall/context.ts`, `process/state.ts` | Enforce task-local pagination, search, UTF-16 byte/page reads, per-round quotas and live grant rechecks. |
| Resume | `runtime/sessions.ts`, `runtime/archive.ts`, `packages/apps/mixia-cli/api/tasks.ts` | Persist versioned kernel checkpoints and restore prior history and view metadata cleanly on `session.resume`. |
| Future prose summaries | *(deferred)* | Optional model-generated prose summarization after long-session evaluation, keeping deterministic selection as fallback. |

## Acceptance criteria

- A late correction survives a long run and a worker revision. The model can
  retrieve the exact earlier instruction and distinguish it from the correction.
- A large tool result remains associated with its call. Paging reaches both
  ends without skipping content, duplicating history or exceeding the budget.
- A worker cannot retrieve parent or sibling conversations. Revoked grants stay
  revoked. Public events and reports contain no recalled text.
- Old and new checkpoints resume with the current assignment intact. A single
  inference slot can complete the workflow without a scheduling deadlock.
- Compare against the current window on identical tasks. Measure correct task
  completion, exact recall, input size, extra calls and latency.
