# Mixia client examples

[Build and initialize the home](../README.md#quick-start) before running these examples.
Run the commands from the repository root with `DATA_DIR="$PWD/.mixia"`.

## Using the headless CLI over stdio

[Configure the model, adapter and key](configuration.md#model-provider) in `$DATA_DIR/config.toml`. Stop the daemon if it owns this home. Launch Node directly so stdout contains only JSON-RPC messages. The server waits for input without a prompt.

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

### Check the connection with `server.heartbeat`

You can test the server without configuring an API key by sending one JSON-RPC 2.0 request line on stdin:

```json
{"jsonrpc":"2.0","id":1,"method":"server.heartbeat"}
```

The server replies immediately on stdout:

```json
{"jsonrpc":"2.0","result":{"status":"ok","time":1797321600000,"uptime_ms":42,"active_tasks":0,"pending_permissions":0},"id":1}
```

Keep stdin open while tasks run—closing stdin cancels active kernels and drains pending replies cleanly before exit.

### Example project

Place a reusable asset such as `logo.svg` in `.mixia/workspaces/global`, then start a multi-worker kernel over stdin:

```json
{"jsonrpc":"2.0","id":2,"method":"kernel.start","params":{"workspace_id":"website","prompt":"Build a responsive landing page using logo.svg from global storage. Delegate design and implementation separately. Request share.copy.global.workspace for the transfer. Inspect the result, request any corrections, and update WORKSPACE.md."}}
```

A successful start returns a task ID immediately. This example shortens the ID. Use the returned `tid` to track the task.

```json
{"jsonrpc":"2.0","result":{"tid":"K","workspace_id":"website"},"id":2}
```

Replace `K` with the actual ID and send the next line to the same process.

```json
{"jsonrpc":"2.0","id":3,"method":"task.wait","params":{"tid":"K"}}
```

The reply stays pending until the task finishes. Watch for `runtime.event` notifications addressed to the user. While waiting, use separate request IDs to inspect `permission.request.list` and respond with `permission.request.decide`. See the [example exchange](api.md#example-exchange). The reply with `id: 3` contains the final task status and any submitted result. Use `task.report` for usage totals. Inspect generated files in `$DATA_DIR/workspaces/website`.

---

## Embedding Mixia

`mixia-core` can be embedded directly into any Node.js or TypeScript application without spawning the CLI. Inject your chosen provider adapters, ability packs, worker presets, skills, or a scripted `executor` through core contracts:

```ts
import { createRuntime } from 'mixia-core'
import { filesystem, verification } from 'mixia-fs'
import { sharing } from 'mixia-share'
import { loadConfiguration } from 'mixia-config'
import { openAIAdapters } from 'mixia-openai'

const { model, models, providerBundle } = await loadConfiguration('.mixia')
const routes = Object.fromEntries(
    Object.entries(providerBundle.models).map(([id, entry]) => {
        const { adapter, api_key, ...options } = entry.provider
        return [id, openAIAdapters[adapter]({ ...options, apiKey: api_key })]
    }),
)
const runtime = await createRuntime({
    directory: '.mixia/workspaces',
    model,
    modelProfiles: models,
    models: routes,
    limits: { depth: 4, concurrency: 3, rounds: 40, tokens: 100_000 },
})

runtime.catalog.register(filesystem(runtime.storage))
runtime.catalog.register(verification(runtime.storage))
runtime.catalog.register(sharing(runtime.storage))

if (!runtime.storage.list().includes('demo')) {
    await runtime.storage.create('demo')
}

const tid = await runtime.start(
    'demo',
    'Summarize the project files and record key findings in WORKSPACE.md.',
    ['fs.list.workspace', 'fs.read.workspace'],
)

const result = await runtime.wait(tid)
console.log(result)
```

- **Live model & effort switching**: Inspect profiles with `runtime.listModels()` and call `await runtime.switchModel({ tid, model, reasoning_effort })` to switch a running task (compacting automatically to fit the target model's context window) or omit `tid` to update the default for future tasks.
- **Observe live events**: Iterate `runtime.stream(signal)` before starting work to consume operational `RuntimeEvent` records.
- **Interactive approvals**: On `ability_requested` events targeting `user`, inspect `runtime.requests()` and resolve them via `runtime.decide(requestId, approved)`.
- **Custom ability packs**: Register packs with Zod 4 `z.strictObject(...)` argument schemas so the runtime automatically derives model-facing JSON Schema and validates arguments before checking grants.
- **Deterministic testing**: Supply an `executor` callback in place of a live model to script inference turns, tool calls, permission requests, and deliverable reviews with zero network calls.
