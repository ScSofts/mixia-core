# Data directory and configuration

Run these commands from the repository root after installing dependencies with Yarn Classic.
The `daemon` script builds the workspaces before launching the daemon.

```bash
DATA_DIR="$PWD/.mixia"
yarn daemon init --path "$DATA_DIR"
yarn daemon run --path "$DATA_DIR"
```

Alternatively, run the same script with npm. Setting `MIXIA_HOME` for each command keeps paths with spaces intact when npm forwards arguments on Windows.

```bash
DATA_DIR="$PWD/.mixia"
MIXIA_HOME="$DATA_DIR" npm run daemon -- init
MIXIA_HOME="$DATA_DIR" npm run daemon -- run
```

Both sequences print the initialized directory, then leave the foreground process running.
With the default listener, expect output like this on stderr.

```text
Initialized Mixia home /home/sam/mixia/.mixia
mixia-daemon listening on http://127.0.0.1:4789 (home: /home/sam/mixia/.mixia)
mixia-daemon bearer token file: /home/sam/mixia/.mixia/daemon/auth.token
```

See [expected command output](daemon.md#expected-command-output) for background operation.
To use the headless stdio server instead, stop the foreground daemon with Ctrl+C first.

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR"
```

The CLI waits silently for a JSON line on stdin. Send the [heartbeat request](api.md#example-exchange)
to check that stdout returns a response with `"status":"ok"`.

`--path` (or `-p`) selects a directory. Relative paths resolve from the current
working directory. When omitted, initialization and startup use `MIXIA_HOME` and then `.mixia`.
For `status`, `restart`, and `stop`, see [local daemon management](daemon.md#manage-a-local-daemon).
Edit `network.host`, `network.port`, `network.allow_remote`, and `supervisor.workspace`
in `daemon/daemon.toml`, then use `yarn daemon restart` or `npm run daemon -- restart`.
An optional positional workspace overrides the startup workspace for `mixia-cli`, for
example `node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website`.

The daemon's `init` command generates the root and worker TOML files from
[runtime defaults and presets](../packages/core/mixia-config/settings/defaults.ts).
It validates listener and workspace flags against the [daemon schema](../packages/apps/mixia-daemon/config/schema.ts)
before writing `daemon.toml`. It also installs [editable starter files](../packages/apps/mixia-daemon/template)
and initializes `auth.token` and `versions.json` under `$DATA_DIR/daemon/`.
It fills missing files and preserves existing ones. Normal startup requires a
root `config.toml`. If missing, Mixia exits with status 1, writes the initialization
command to stderr and leaves the directory unchanged. Core server stdout carries only
[JSON Lines messages](api.md). See [daemon configuration](daemon.md) for `daemon.toml`.

## Layout

```text
$DATA_DIR/
├── config.toml
├── memory.md
├── history/              private task journals, created when persistence is enabled
├── SOUL.md
├── workers/
│   ├── common/          config.toml, SOUL.md
│   └── config-global/   config.toml, SOUL.md
├── skills/
│   └── skill-creator/   SKILL.md
├── abilities/
│   ├── fs/              index.ts, fs.ts
│   ├── config/          index.ts, workspace-config.ts, global-config.ts
│   ├── script/          python.ts, nodejs.ts
│   └── shell/           index.ts, shell.ts
└── workspaces/
    ├── global/             WORKSPACE.md
    └── <workspace-id>/     WORKSPACE.md, workspace-config.toml
```

Keep the data directory private. The server holds `.cli.pid` at the root while
running. Runtime metadata and plaintext session checkpoints live under
`workspaces/.runtime/`. The server discovers regular workspace directories on
startup. Older flat storage layouts are left in place. Back up existing data before
moving regular workspaces, `global` and their matching `.runtime` into `workspaces/`.

## Global settings

Edit `config.toml` and restart the server. Mixia uses `smol-toml` to decode the files
and Zod to validate global, worker and workspace settings. Unknown settings, invalid
TOML and references to missing skills cause startup errors.

Inspect the generated `config.toml` for the defaults in your installed version.
Uncapped token and cost budgets are omitted. Generated worker files leave `model`
unset so workers inherit later model changes.

- `workspace` selects the initial workspace. If the key is absent, the fallback
  is `default`. Initialization creates only the global workspace. The server creates
  the selected regular workspace at startup if needed.
- `model` selects the default model on the [configured provider](#model-provider).
  A worker or workspace can override the model on that same connection.
- `persist = false` keeps new histories in memory and disables session checkpoints. Workspaces remain on disk.
- `limits` accepts the [core limit names](../packages/core/mixia-core/contracts/agent.ts).
  `workers` caps the shared worker pool. Dedicated kernel processes count against
  inference limits during turns but use no worker slots. Idle worker processes
  retire after `workerIdleMs` milliseconds or sooner on contention. `agentMs`
  bounds one CLI agent decision including startup, in milliseconds. These three
  settings require positive integers. Live resizing does not modify TOML.
  Optional `tokens` and `cost` cap reported usage across a kernel tree. Set
  both [provider prices](#model-provider) to track cost.
- `generation` passes numeric `temperature`, `top_p`, `max_output_tokens` or
  `max_completion_tokens` to the provider. Only set fields your provider supports.

Root `SOUL.md` supplies kernel instructions. Root `memory.md` supplies shared
kernel context across workspaces. Both go to the configured kernel model.
Workers receive their own instructions and explicitly selected context.

### Model provider

The daemon and headless CLI both read `$DATA_DIR/config.toml` on startup.
Edit the existing top-level `model` and `[provider]` table in place. Choose one
adapter and use a key issued for that endpoint.

For OpenAI Responses, replace the placeholder with your key.

```toml
model = "gpt-4.1-mini"

[provider]
adapter = "openai-responses"
api_key = "your-openai-key"
```

For a Chat Completions service, use the full request URL. This example assumes
a local server that accepts requests without a key.

```toml
model = "your-local-model"

[provider]
adapter = "chat-completions"
endpoint = "http://127.0.0.1:8080/v1/chat/completions"
```

- The adapter determines the request format. Either adapter accepts an HTTP(S)
  `endpoint`. Omitting it selects the corresponding OpenAI API.
- Mixia sends `api_key` as a bearer token. Remove the previous key before changing
  services. Omit the field for a keyless endpoint. Startup and heartbeat work without a key.
- For cost tracking, set both `input` and `output` under `[provider.prices]`
  to nonnegative amounts per million tokens. These rates apply to all models on the connection.
- Keep the file private. On POSIX, a file containing a key must be owner-only
  (`chmod 600 "$DATA_DIR/config.toml"`). Keep keys out of prompts and workspaces.

**Upgrading an existing home**

Move model settings and credentials from the environment or `daemon/secrets.env`
into the root file. Mixia ignores those old sources and leaves existing files intact.
Replace the old top-level `chat_endpoint` with `[provider]` settings as shown above.
Restart the CLI or run `yarn daemon restart` (or `npm run daemon -- restart`).

## Context and retention

With persistence enabled, back up `history/` and `workspaces/.runtime/` together.
Task messages and versioned instructions are private plaintext JSON Lines files.
There is no automatic expiry. Use `history.delete` to remove an inactive session.

The optional `[context]` table accepts `window` and `reserve` in tokens. Reserve
defaults to zero. Leave both unset to retain the character budget in
`limits.contextChars`. Optional `recent` sets the preferred minimum number of
recent tokens for automatic compaction, subject to the available space.

- Under `[context.compression]`, `enabled` controls automatic compaction. The
  default `trigger` is 0.85 and `target` is 0.57 of the available history budget.
  Both must be between zero and one, with the target below the trigger.
  `segment_size` and `summary_size` default to 8192 and 1024 tokens. The
  default `max_levels` is two.
- Under `[context.retrieval]`, `enabled` controls recall, `max_requests` defaults
  to eight per inference round and `max_tokens` defaults to 4096 for a read.
- Under `[context.view]`, `max_bytes` (default `8192`) and `max_lines` (default
  `300`) cap inline tool results, `view-*` replies, initial file pages and text writes
  without restricting the underlying view scope. `max_file_bytes` (default `2097152`)
  remains an additional ceiling if set below `max_bytes`. Files larger than one page
  return a bounded page with `truncated: true`, a `next` byte offset, and a `call_id`
  referencing the entire file at its observed version. Subsequent `view-read` calls use
  positional reads (and chunked line seeks), while `view-search` and `view-match` use
  streaming scans and return `CONFLICT` if the file changes. `max_store_bytes` (default
  `16777216`) bounds the per-task in-memory view cache for non-file tool outputs. With
  persistence enabled, `history/<kernel-tid>/<tid>.views.jsonl` records text views and
  lightweight file-view metadata for on-demand reload or `session.resume`.
- A process-local cache retains up to 512 recent file digests, keyed by absolute
  path, device, inode, size and timestamps. An uncached partial read omits the
  revision unless `include_revision` is true. Explicit revision requests may read
  the entire file. Use `fs.stat` with `include_revision: false` for metadata alone.
- The CLI estimates tokens. Embedded hosts can inject `countTokens(model, text)`.
  See [context compression](design/compression.md) for the budgeting rules.

## Workers, skills and abilities

Each `workers/<id>/` adds a preset or overrides a built-in preset with the same ID.
Supply a nonempty `SOUL.md` and a `config.toml`. The folder ID remains stable in
task records. The kernel can select the worker by its configured name or folder ID.

| Worker setting | Meaning | Default when omitted |
|---|---|---|
| `name` | Unique name used for delegation | Folder ID |
| `description` | What the worker does and when to select it | Resolved name |
| `model` | Model identifier on the configured provider | Global model |
| `skills` | Array of skill IDs to load | Empty array |
| `supported_abilities` | Array of compatible abilities or pack names | `["*"]` |
| `[generation]` | Numeric generation settings for this worker | Inherit each omitted key from global settings |

Use ASCII letters, digits, underscores and hyphens for worker names and IDs.
Start with a letter or digit. Matching is case-sensitive. The name `kernel` is
reserved. A name may equal its own folder ID, but cannot match another worker's
name or ID. Conflicts fail at startup. Use `worker.preset.list` to inspect resolved
metadata after restarting. Worker instructions and skill contents stay private.

Each skill ID refers to `skills/<id>/SKILL.md`. The global skills array selects
kernel skills. Each worker selects its own. A preset's `supported_abilities` limits
what can be delegated. The default `["*"]` permits compatibility with any pack.
Workers start with only the grants their parent explicitly delegates.

The CLI registers the built-in filesystem, sharing, verification and global
configuration packs explicitly. When `[sandbox].enabled = true` is configured in
`$DATA_DIR/daemon/daemon.toml`, `mixia-daemon` additionally registers `mixia-sandbox`
(`sandbox.bash`, `sandbox.python`, `sandbox.node`) with independent
`[sandbox.toolchains.*]` image, CPU, memory, PID, tmpfs, timeout and `allow_network`
policies (network disabled by default). Key `[sandbox]` host settings:

| Setting | Default | Purpose |
|---|---|---|
| `enabled` | `false` | Enable Docker sandbox tools and startup orphan reconciliation |
| `transport` | `"auto"` | `"auto"` (Unix socket on POSIX when present, else CLI), `"socket"`, or `"cli"` |
| `docker_socket` | `"/var/run/docker.sock"` | Local Docker Engine Unix socket path (overridden by `DOCKER_HOST=unix://...`) |
| `docker_bin` | `"docker"` | CLI executable used when `transport` resolves to `"cli"` |
| `mount_mode` | `"auto"` | `"auto"` (live Linux `rslave` when `CAP_SYS_ADMIN` is available, else recreate), `"rslave"`, or `"recreate"` |
| `host_data_dir` | *(unset)* | Optional Docker-host path prefix when `mixia-daemon` runs inside a container with a different mount path |
| `user` | `"65532:65532"` | Unprivileged container `uid:gid` (align with host `uid:gid` or directory ownership on native Linux ext4) |
| `cleanup_timeout_ms` | `10000` | Timeout in ms for container teardown, stray-PID checks and unmount operations |
| `container_idle_ms` | `60000` | Idle TTL in ms for warm read-only worker slot containers |

`WORKSPACE.md`, `workspace-config.toml` and `.runtime` can never be mounted writable
in any container, and kernels are limited to read-only workspace access
(`lock_scopes = []`) while container `/tmp` and `/scratch` remain writable `tmpfs`.
The TypeScript files in `abilities/` are starter notes; the server never imports code
from the data directory.

### Modifying global agent settings

The bundled worker folders are `common` and `config-global`. Use `common` for
general tasks. Delegate changes to the root `config.toml` to `config-global`.
The runtime checks the canonical worker ID and grants for each operation.

- `config.global.read` returns the saved model, kernel skill IDs, generation
  settings and revision. It omits provider connection details and host settings.
- `config.global.update` requires both read and update grants. It checks the
  revision, validates the changes and writes the file atomically. Skill IDs
  replace the list. Generation fields merge into existing settings.

The default kernel grants exclude these operations. A client can approve an
explicit request or delegate `config.global` to authorize both. Changes take effect
after restart. Environment and workspace overrides still apply. Saving serializes
the TOML again, so formatting and inline comments can change. Provider endpoints,
runtime limits, credentials and workspace selection remain host-controlled.

## Workspace settings

Each regular workspace has a shared `WORKSPACE.md` and a host-managed
`workspace-config.toml`. Its optional `model` selects the kernel model on the
next kernel start. Leave the file empty to inherit the global model. Workspace
settings are readable with file access, so keep secrets elsewhere. Ordinary
file tools cannot replace these settings. Forks copy them and merges keep the
destination's settings. The reserved `global` workspace has a shared document
and hosts no kernel.
