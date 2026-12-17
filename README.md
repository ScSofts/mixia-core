# Mixia

Mixia is a local agent backend. A client sends requests to a kernel, which delegates work to agents, reviews their deliverables and can request revisions on the same task. The server streams [JSON Lines messages](docs/api.md) over stdin and stdout. Clients own presentation.

## Project status

Mixia has seven packages and 24 JSON Lines methods. Agents use [structured messages and private recall](docs/design/compression.md). The next milestone is to repeat the website project with a live model and inspect the rendered page.

See [implementation progress](docs/plan.md#15-implementation-roadmap), [verification results](docs/plan.md#16-verification-plan) and [next steps](docs/plan.md#19-next-steps).

## Run

Use Node.js 22.18 or newer and Yarn Classic. Run these commands from the repository root in PowerShell.

```powershell
yarn install --frozen-lockfile
yarn build
$DATA_DIR = Join-Path $PWD ".mixia"
node packages/mixia-cli/bin.js --init --path $DATA_DIR
$env:OPENAI_API_KEY = "<your key>"
node packages/mixia-cli/bin.js --path $DATA_DIR website
```

Model calls incur provider charges. For an OpenAI-compatible Chat Completions provider set `MIXIA_CHAT_ENDPOINT` to the full endpoint URL, `MIXIA_MODEL` to its model name and optionally `MIXIA_CHAT_KEY`. The OpenAI key is never forwarded to that endpoint. Set `MIXIA_INPUT_PRICE` and `MIXIA_OUTPUT_PRICE` in currency units per million tokens for cost estimates. With no rates configured, recorded cost is zero.

Run initialization once per data directory. With the local command on PATH, the equivalent commands are `mixia --init --path $DATA_DIR` and `mixia --path $DATA_DIR website`. Startup requires the root `config.toml`. See [configuration](docs/configuration.md) for the layout, precedence and worker settings. To check the connection without an API key, send one line on stdin.

```json
{"id":1,"method":"workspace.list"}
```

On a fresh home the response is one line on stdout.

```json
{"v":1,"type":"result","id":1,"result":["website"]}
```

Keep stdin open while tasks run. Closing it cancels active kernels. See the [API reference](docs/api.md) for requests, events, permission decisions and reports.

### Example project

Place `logo.svg` in `.mixia/workspaces/global` before starting the project. Send the following request on stdin.

```json
{"id":2,"method":"kernel.start","params":{"workspace_id":"website","prompt":"Build a responsive landing page using logo.svg from global storage. Delegate design and implementation separately. Request share.copy.global.workspace for the transfer. Inspect the result, request any corrections, and update WORKSPACE.md."}}
```

Use `permission.list` to inspect pending requests and `permission.decide` to answer them. Use `task.report` with the returned kernel ID to inspect the deliverables. The generated project is under `.mixia/workspaces/website`. No shell or browser pack is installed. Validate visual claims separately.

## Embed

Mixia uses Zod 4 to validate requests, configuration and provider data. When
registering an ability pack, supply each tool's `parameters` as a Zod object.
Custom packs that supplied raw JSON Schema must migrate to Zod. Use
`z.strictObject(...)` to reject unexpected fields.
The runtime generates the model-facing JSON Schema and validates arguments
before resolving grants and running the tool.

```ts
import { createRuntime } from 'mixia-core'
import { filesystem } from 'mixia-fs'
import { sharing } from 'mixia-share'
import { openAI } from 'mixia-openai'

const model = 'gpt-4.1-mini'
const runtime = createRuntime({
    directory: '.mixia/workspaces',
    model,
    models: { [model]: openAI() },
    limits: { depth: 4, concurrency: 3, rounds: 40, tokens: 100_000 },
})
runtime.catalog.register(filesystem(runtime.storage))
runtime.catalog.register(sharing(runtime.storage))
if (!runtime.storage.list().includes('demo')) runtime.storage.create('demo')
const tid = runtime.start('demo', 'Summarize the project files.', ['fs.list.workspace', 'fs.read.workspace'])
console.log(await runtime.wait(tid))
```

Subscribe to `runtime.stream(signal)` before starting work to observe events. For interactive embedding, inspect `runtime.requests()` on `ability_requested` and answer user requests via `runtime.decide(id, approved)`. A request remains blocked until decided or cancelled. Supply an `executor` instead of a model for scripted inference turns. It receives a snapshot of the current task, ordered mail, messages, tools, prior call results and an abort signal. It returns calls, accepted child IDs or a deliverable. Use `workers` and `skills` to configure presets. `loadSkill` reads a JSON Skill object. The preset wildcard describes compatibility only.

## Storage and runtime boundaries

- Use one runtime per storage directory. Start multiple kernels with `runtime.start` on that instance. The CLI takes a process lease. File locks, document mutexes and grant checks apply to operations through Mixia. External programs can bypass them. Keep the storage root private and avoid concurrent external changes.
- The host, its adapters and registered packs are trusted Node.js code. Agents receive tool schemas and selected input, never host objects. Do not install untrusted packs. File checks reject traversal, links and non-portable names. They are not an OS sandbox.
- Protect the CLI's plaintext `history/` and `workspaces/.runtime/` directories. Recovery carries the kernel conversation and outcomes into a fresh task tree. It does not replay in-flight calls or restore privileges. Reports are returned on demand over the API.
- Waiting for children releases inference capacity. Incoming mail can interrupt a wait so the parent can handle a permission request and wait again. Runtime budgets aggregate provider-reported usage per tree after each inference. In-flight requests can overshoot the budget. Timeouts and cancellation rely on cooperative tools. Local snapshot, merge and file operations run synchronously, so large trees can delay other tasks.
- Files use SHA-256 revisions and UTF-8 byte offsets. Writes and reads are bounded to 200 lines or 2,048 bytes per call. Native transfers preserve binary data. The merge unit is a file or directory. Divergent edits to one file require review.
- `yarn typecheck` builds the TypeScript project references. The scenario matrix in [section 16](docs/plan.md#16-verification-plan) describes runtime checks.

## Development workflow

Keep feature code in focused modules and expose it through the package entry point.
Use functions and typed factories to compose behavior. Keep branches flat and use
braces for every control statement. ESLint enforces a 300-line source file limit.

Run `yarn typecheck` after each phase. Once implementation is complete, run
`yarn format`, `yarn lint`, `yarn format:check` and `yarn test`. The test command
builds the packages before running the Node.js unit tests. Lint warnings fail the run.
