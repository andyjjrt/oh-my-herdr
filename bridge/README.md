# omh-bridge

Optional integration between [weftline](../../weftline) and oh-my-herdr over a [spool](../../spool) document store. It lives in the oh-my-herdr repository but is not part of the plugin: oh-my-herdr never loads, imports or needs it. It is an external daemon plus weftline plugins that share one protocol, and it talks to oh-my-herdr only through the `.omh/` contract.

```
weftline ──plugins (weftline/)──▶ spool ◀── omh-bridge (daemon/) ──▶ .omh/ ──▶ oh-my-herdr leads (herdr / hc)
```

| Path | What it is |
| --- | --- |
| `PROTOCOL.md` | The directory protocol in spool: requests, batches, intents, drafts, coverage, status, logs. |
| `daemon/` | `omh-bridge`, a Rust daemon: mirrors `.omh/` into spool and turns intents into lead actions. |
| `docker/` | The `omh-weftline` image: weftline core, scribe and the Discord bot in one container (`Dockerfile`, bundled `weftline/weftline.yaml`, `entrypoint.py`, `test-image.sh`). |
| `weftline/` | weftline plugins (scribe: collect requests while chatting; `omh_discord`: the Discord front end, with run cards and buttons; trigger: bridge reports as background, for other front ends). See `weftline/README.md`. |

spool and oh-my-herdr stay generic: spool knows nothing about this protocol, and oh-my-herdr only exposes its `.omh/` contract (`events.jsonl`, `draft.md` and its digest, `.omh/approvals/<run>`, `OMH_RUN`; defined by [`docs/external-contract.md`](../docs/external-contract.md), which is authoritative: follow it and do not redefine it here). Everything that has to track both lives here, in `bridge/`.

All commands below run from this directory (`bridge/`).

## Install

A release (tag `bridge-vX.Y.Z`, see [Releasing](#releasing)) publishes two things, one for each side:

| Where | What | Get it |
| --- | --- | --- |
| The herdr machine (repos, `hc` / `herdr`, Claude Code) | `omh-bridge`, one static binary | `omh-bridge-<version>-<target>.tar.gz` from the GitHub release (macOS arm64 / x86_64, Linux x86_64 / arm64) |
| The weftline machine (can be the same one) | weftline core with scribe and the Discord bot, one container | `docker pull ghcr.io/andyjjrt/omh-weftline:<version>` |

spool runs as its own container (`ghcr.io/lumewarp/spool`), anywhere both sides can reach; `dev/spool.yaml` is a starting config with one token per role.

### The weftline container

```sh
docker run -d --name omh-weftline --restart unless-stopped -v omh-weftline-data:/data \
  -e LLM_BASE_URL=https://your-endpoint/v1 -e LLM_API_KEY=... -e LLM_DEFAULT_MODEL=... \
  -e SPOOL_URL=http://<spool-host>:8787 -e SPOOL_WEFTLINE_TOKEN=<spool token> \
  -e DISCORD_BOT_TOKEN=... -e DISCORD_ALLOWED_USERS=<id>,<id> \
  -e DISCORD_PROJECTS='omh=<channel id>,<channel id>;rosetta=<channel id>' \
  ghcr.io/andyjjrt/omh-weftline:<version>
```

The entrypoint checks the Discord settings, starts scribe on `127.0.0.1:8790` inside the container, then weftline core (port 8787), then the Discord bot once core answers `/healthz`; if one of them exits, the others are stopped and the container exits, so use a restart policy. `SCRIBE_TOKEN` and `DISCORD_PLUGIN_TOKEN` only connect processes inside the container and are random per start unless set. Nothing outside the container needs port 8787, so it need not be published. Data (weftline's SQLite and the bot's state) is in `/data`. Without `DISCORD_BOT_TOKEN` only core and scribe start (`SCRIBE_PROJECTS` is then required), for a front end of your own. `SPOOL_ROOT` (default `omh`) is the spool root under which every project lives.

#### Projects and channels

`DISCORD_PROJECTS` maps each project to its channels: `<project>=<channel id>,...;<project>=...`. A channel (and its threads) belongs to one project; a project may have several channels. Spool keys put every project under one root, `SPOOL_ROOT` (default `omh`): `<root>/<project>/requests/` and `<root>/<project>/batches/`. Tokens are granted on `<root>/` once (`SPOOL_WEFTLINE_TOKEN`: read and write on `omh/`), so adding a project only means adding it to `DISCORD_PROJECTS` and `bridge.yaml`; spool needs no change and no restart. The project code is the key segment right after `<root>` and the `code` of that project in the bridge's `bridge.yaml`, where `prefix` must be set to `<root>/<project>` (for example `omh/travel-spend`); the bridge does not read `SPOOL_ROOT`. The bot puts the channel's project into each run's context and weftline binds it to every scribe tool, so the model cannot write to another project; scribe also refuses projects it was not started with.

#### Discord

1. In the Discord Developer Portal, create an application, add a bot, copy its token, and turn on the **Message Content** intent.
2. Invite it with the `bot` and `applications.commands` scopes and these permissions: View Channels, Send Messages, Send Messages in Threads, Read Message History, Attach Files. The bot registers `/plan` in each guild when it connects; if the `applications.commands` scope is missing, the sync logs a warning and `/plan` does not appear, so re-invite the app with both scopes.
3. List who may use it: `DISCORD_ALLOWED_USERS`, and the channels in `DISCORD_PROJECTS`. Both are required (the container does not start without them), because the bot files approvals that start coding agents.

Mention the bot, or reply to it. Answers stream into one message with the scribe steps above them; one answer at a time per member and channel; a message that is only `reset` (or `重置`, `新對話`, …) starts a new conversation. Each member has one conversation per channel (session `discord/<guild>:<channel>:<user>`). An answer in progress survives a restart of the container. The chat code is ported from [rosetta](https://github.com/andyjjrt/rosetta)'s Discord bot.

Planning is started with `/plan`, and approving a draft is done with buttons, not by the model:

- **`/plan`**, run by any member in `DISCORD_ALLOWED_USERS` in a project channel (or a thread of one), opens **one batch with every request of that channel's project that is not planned yet**, whoever filed it. The bot replies in the channel with the batch and request IDs; the draft card goes to that channel and mentions the member who ran `/plan`. With nothing to plan it tells the invoker, and only they see that reply. A request is planned once a triage intent of one of the project's batches lists it, unless that batch was cancelled as a whole (a cancel intent without a `run`): then its requests count as unplanned again. The model can also open a batch when a member asks it to plan in chat.
- When the triage lead's draft is ready, the bot posts a **run card** in the channel where `/plan` was run, mentioning the member who opened the batch: title, digest, covered requests, coverage errors, the draft as `draft.md`, and **Approve**, **Request changes** and **Cancel**. The card is edited in place as the run moves on (approved, running with its wave, alert, finished); the bot mentions the member separately only when a run needs them (alert, lead gone, approval rejected, finished). The model then summarises the draft in a reply to the card.
- **Approve** files the approve intent with the card's digest; a card whose draft was revised gets new buttons, and the old ones stop working. **Cancel** asks for confirmation first. **Request changes** hands the turn to the model, which asks what to change and files it with `run_revise`.
- Any member in `DISCORD_ALLOWED_USERS` may press the buttons, in a channel of the card's project; the card shows who approved. The model has no approve or cancel tool, so nothing it reads (a draft, a quoted message) can approve. Buttons keep working across restarts.

The bundled config is `docker/weftline/weftline.yaml`. To change it (another model, more tools), mount your own directory over `/etc/weftline` and keep the scribe tool server, the discord plugin, and the discord agent's `bind` of `session_id` and `project` and its hook (core waits the full hook timeout on every turn for a hook plugin that is not connected); set `WEFTLINE_PORT` if you change `server.listen`. `docker run ... ghcr.io/andyjjrt/omh-weftline:<version> --check` validates a config without starting anything.

### omh-bridge

Put the binary on the herdr machine's `PATH`, write a `bridge.yaml` (see [Configuration](#configuration-bridgeyaml)), and run it, preferably in a Herdr app pane so leads open in its tabs:

```sh
omh-bridge run --config bridge.yaml
```

Leads read requests over the spool MCP, so register spool with Claude Code on that machine (`claude mcp add --transport http spool http://<spool-host>:8787/mcp --header "Authorization: Bearer <lead token>" --scope user`) and add that host to spool's `allowed_hosts`.

Or build it from source: `cargo install --locked --git https://github.com/andyjjrt/oh-my-herdr omh-bridge` (Rust 1.99.1+).

## Build and test

The bridge depends on `spool-client` (and, for its integration tests, `spool`) pinned to a spool release tag in `Cargo.toml`; `Cargo.toml` shows how to patch them to a local `../../spool` checkout. The plugin tests (`make plugin-test`) need `../../spool` built and `../../weftline` (for the `weftline-plugin` client) beside oh-my-herdr.

```sh
cargo build --release
cargo test --workspace
```

The tests above use a fake `hc` / `herdr` CLI. `daemon/tests/e2e_hc.rs` also runs the bridge end to
end against a **real herdr-core server**: spool, the mirror / intent / health loops, `hc run` /
`get` / `send` / `kill` / `ls --label`, git worktrees and `.omh/` files are all real, and only the
lead is fake. `daemon/tests/support/fake_lead.py` (Python 3.9+, no model, no quota) stands in for
`claude` + oh-my-herdr: it reports its status to hc with OSC 7501 (`ESC ] 7501 ; state=idle BEL`,
extra fields joined with `:` as in `kind=permission:state=blocked`), answers the bridge's triage
and revise prompts by writing `draft.md` and `draft` events, and as an execution lead claims the
approval drop file the way oh-my-herdr's `pollApprovals` does. The tests cover triage, revise,
approve, finish, duplicate approve, closing the idle triage lead, a blocked lead, cancelling one
of two draft runs, and a killed lead. They are skipped unless you ask for them:

```sh
OMH_BRIDGE_E2E=1 cargo test -p omh-bridge --test e2e_hc -- --nocapture
```

The herdr backend has no such test: `herdr agent start --kind claude` needs the real agent.

`make image` builds the weftline image as `omh-weftline:dev`, and `make image-test` builds it and runs `docker/test-image.sh` against a real spool container (config check, Discord settings refused before start, startup, scribe writing a request into spool, a run of the `discord` agent through the bot's weftline client and hook, clean stop; no Discord connection).

## Releasing

Set the version in `Cargo.toml` (`[workspace.package]`), commit, and push a tag `bridge-vX.Y.Z` (`bridge-vX.Y.Z-rc.1` for a pre-release). `.github/workflows/bridge-release.yml` checks the tag against `Cargo.toml`, runs the Rust and plugin tests, builds the four binaries, smoke-tests the image, pushes `ghcr.io/<owner>/omh-weftline:X.Y.Z` (and `latest` unless it is a pre-release) for amd64 and arm64, and creates the GitHub release. The pinned versions of the other projects are the spool tag in `Cargo.toml` (also the spool image the smoke test uses) and `ARG WEFTLINE_VERSION` in `docker/Dockerfile` (the weftline image and Python client); bump them there.

## Compatibility

| Component | Required |
| --- | --- |
| spool | the tag pinned in `Cargo.toml` (`v0.1.0`) |
| oh-my-herdr | this checkout, 0.5.2 or later (`.omh/events.jsonl`, approval drop files, `OMH_RUN`) |
| weftline | 0.1.1 or later (plugin protocol `/plugin/v1`); the image ships `ARG WEFTLINE_VERSION` (`0.1.2`) |

## Bridge (`daemon/`)

### Configuration (`bridge.yaml`)

```yaml
spool_url: http://127.0.0.1:8787
token_env: SPOOL_BRIDGE_TOKEN     # or token_file: /path/to/token (preferred)
backend: auto                     # auto | herdr | hc
max_parallel: 2
state_dir: ./bridge-state
# Optional: override the environment allowlist forwarded to child CLI processes.
# child_env_allow: [PATH, HOME, USER, LOGNAME, SHELL, TERM, LANG, "LC_*", TMPDIR, "XDG_*", OMH_DIR, CLAUDE_CONFIG_DIR, "HERDR_*", "HC_*"]
projects:
  omh:                            # project code
    repo: /path/to/oh-my-herdr
    worktree_root: /path/to/worktrees
    prefix: omh/omh               # required: <SPOOL_ROOT>/<project code>; the default is the bare project code
```

Run it with:

```sh
omh-bridge run --config bridge.yaml
```

| Field | Default | What it does |
| --- | --- | --- |
| `spool_url` | required | Base URL of the spool server (`http://` or `https://`). |
| `token_env` **or** `token_file` | required (one only) | Where the spool bearer token comes from: the name of an environment variable, or a file whose trimmed content is the token (`token_file` is preferred so the token is not even in the bridge's own environment). The token is kept in memory, never passed on a command line, and never forwarded to child processes (`token_env` is rejected if it matches `child_env_allow`). |
| `backend` | `auto` | How leads are launched and addressed: `auto`, `herdr`, or `hc` (see below). |
| `max_parallel` | `2` | Maximum active execution runs per project (`approved`, `running`, or `alert`); further approvals are queued. Must be greater than 0. |
| `lead_command` | `[claude]` | Program and arguments the `hc` backend runs as a lead (after `env OMH_RUN=<run>` for execution leads). Change it only for testing, e.g. `[python3, -I, daemon/tests/support/fake_lead.py]`; the `herdr` backend always starts `claude`. |
| `child_env_allow` | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LC_*`, `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, `XDG_CACHE_HOME`, `OMH_DIR`, `CLAUDE_CONFIG_DIR`, `HERDR_*`, `HC_*` | Allowlist of environment variable names (or `PREFIX*` patterns) forwarded from the bridge process to child CLI processes (`hc`, `herdr`) after `env_clear()`. Entries are trimmed on load and bare `*` is rejected. |
| `projects` | required | Map of project code to `{repo, worktree_root, prefix?}`. `repo` is the main checkout (the bridge resolves `.omh` the same way oh-my-herdr does: `OMH_DIR`, else the git common directory), `worktree_root` is where execution worktrees are created, and `prefix` is the spool key prefix. Set it to `<SPOOL_ROOT>/<project code>`, for example `omh/travel-spend`; multi-level paths are accepted (trimmed of `/`), while the default (the project code) is not under the root. |
| `state_dir` | required | Local directory for the mirror's `events.jsonl` cursor, one `<project>.events.json` per project. |

### Backends

- `hc` — launches Claude Code leads with `hc run --bg --outlive-parent --cwd <dir> --name omh-<name> --label ... -- [env OMH_RUN=<run>] <lead_command>` (default `claude`), addresses them as `hc:<address>`, polls `hc get --json` until the lead is idle or done (60 s timeout), sends prompts with `hc send`, closes with `hc kill` + `hc rm`, and recovers leads with `hc ls --label ...`. Labels are `project`, `batch`, `role=triage` for triage leads and `project`, `batch`, `run` for execution leads.
  **Herdr app:** when the bridge itself runs in a Herdr app pane (`$HC_TERMINAL_ID` names a terminal carrying `herdr.space`), each lead also gets `herdr.space=<that space>` and `herdr.tab=tbomhb<key>w<n>` (`<key>` is oh-my-herdr's FNV-1a `pathKey` of the project code; up to 4 live leads per tab, then `w2`, `w3`, …), so the app shows leads in their own tabs and oh-my-herdr places each lead's workers in the same space. Outside the app (no `$HC_TERMINAL_ID`, or no `herdr.space` label) leads are plain hc terminals, as before. Placement is best effort: if `hc get` / `hc ls` fails, the lead starts without tab labels and a warning is logged.
- `herdr` — creates a workspace and starts a `claude` agent with `herdr workspace create` / `herdr agent start`, addresses it by pane ID, waits with `herdr agent wait --until idle/done/blocked`, sends prompts with `herdr agent prompt`, closes with `herdr pane close`, and recovers leads by the `omh-<batch>` / `omh-<run>` agent name (herdr has no labels).
- `auto` (default) — probes `hc ls --json`, otherwise `herdr pane list`; if neither is reachable the bridge exits with an error.

No HTTP health endpoint of its own: health is the lead-status loop described below, plus spool's `GET /healthz`.

### Lifecycle

1. **Mirror.** The bridge tails `repo/.omh/events.jsonl` from a persisted byte offset and inode (`<state_dir>/<project>.events.json`), tolerating partial trailing lines and resetting on truncation or file replacement. Events are processed **one at a time**, and the tail state file is updated atomically (temp file + `fsync` + rename + directory `fsync`) only **after** each event is fully applied.
   - **At-least-once & deduplication:** If a handler error occurs (e.g. transient spool 5xx or unparsable `status.md`), the tick stops immediately at that event with the persisted offset still before it, and the mirror loop retries with exponential backoff (up to 30 s). If the bridge crashes after writing to spool and before committing the offset — or if the tail state file is corrupt (which logs a warning and resets to offset 0) — replaying the same events is safe: draft mirror puts and `status.md` updates are idempotent, and lifecycle log entries are written to deterministic keys (`batches/{batch}/log/ev-<offset>-<hash>.md`) with `If-None-Match: *` so replays are no-ops with no duplicate log entries.
   - **Validation & lookup:** Event `run` and `batch` IDs are validated (`^[A-Za-z0-9._-]{1,80}$`, no `.`/`..`) before any filesystem path join or spool key construction; invalid events and malformed JSONL lines are logged and skipped (offset advances). Batch resolution prefers exact `run → batch` over `session → batch`, refreshes on a timer (5 s), on status changes, or on misses, and drops session mappings for terminal/closed runs.
   - **Drafts & lifecycle:** On `draft` it reads `.omh/runs/<run>/draft.md`, recomputes the 8-hex FNV-1a digest (matching oh-my-herdr), parses `covers:`, writes `{prefix}/batches/{batch}/drafts/{run}.md` with frontmatter (`{prefix}` is the project's `prefix`, e.g. `omh/travel-spend`), records the run as `draft` in `status.md`, and recomputes `coverage.md`. The lifecycle events `approved`, `approval_rejected`, `bound`, `wave_settled`, `alert`, `finished`, and `closed` update the run's state in `status.md` (`bound` and `wave_settled` become `running`) and write a deduplicated log entry. Other events and unmapped events are ignored.
2. **Triage.** A `triage` intent starts a triage lead in the project repo, saves `triage_lead` and `requests` in `status.md`, waits for it to be ready, and sends a fixed prompt naming only the batch, request IDs, and spool keys. The lead reads the request documents over the spool MCP, drafts each group with `omh_status draft` and a `covers:` line; each draft event is mirrored and refreshes coverage. The triage lead stays alive to handle revise requests and is closed once all of the batch's runs are `finished`, `closed`, or `cancelled`.
3. **Revise.** A `revise` intent sends a fixed prompt to the batch's recorded `triage_lead`, naming the feedback key and run ID. The lead reads the feedback from spool and updates the draft; the new draft event flows back through the mirror.
4. **Approve.** The bridge checks that the mirrored draft exists and that its `digest` matches the intent. If the project already has `max_parallel` active runs, or the draft's optional `owns:` / `files:` lines overlap an active run's, the run is marked `queued` in `status.md` (with `approved_digest`) and logged; queued runs are retried whenever `status.md` changes or a run is cancelled. Otherwise the bridge creates (or reuses) a git worktree at `<worktree_root>/<run>` on branch `omh/<run>`, starts an execution lead there with `OMH_RUN=<run>` in its environment, waits for it to be ready and for `.omh/runs/<run>/lead.json` to record the lead's address, and only then atomically writes `.omh/approvals/<run>` containing the digest (temp file + rename). The bound execution lead claims that approval file, approves the plan, and wakes itself. `status.md` becomes `approved` with the lead address and digest, and a log line is appended.
5. **Waves, alerts, finish.** The execution lead's `.omh/events.jsonl` entries (`bound`, `wave_settled`, `alert`, `finished`, `closed`, ...) are mirrored by the same loop into `status.md` and `log/`.
6. **Cancel.** A `cancel` intent sends `/omh close <run> force` to a live lead, closes it, marks the run(s) `cancelled` (a batch cancel also closes the triage lead and clears `triage_lead`), and drains queued approvals.
7. **Restart recovery.** On startup the bridge captures spool's current event cursor before scanning so intents written during startup are not missed; re-discovers live leads through the backend (`hc ls` labels or herdr agent names) and fills in any missing `triage_lead` or run `lead`; scans every `batches/*/intent/*.md` and processes valid ULIDs not yet recorded in `processed_intents` (and above any validated `intent_cursor` watermark, ignoring non-ULID filenames); drains queued approvals; and closes triage leads of batches whose runs are all terminal. Any intent that fails transiently during startup scan or live watch is tracked in an in-memory retry set and retried on a timer with exponential backoff (capped at 5 minutes) without requiring a restart. The mirror resumes from its persisted offset/inode. Intent replay from at-least-once events is harmless because of `processed_intents` and replay idempotency.
8. **Health.** Every 15 seconds the bridge checks the triage lead and each non-terminal run lead (`approved`, `running`, `alert`, and similar; not `draft`, `queued`, `finished`, `closed`, `cancelled`, or `gone`). A lead that is gone is logged (`lead gone`) and cleared or marked `gone`; a blocked lead is logged once per episode (`lead blocked, needs a human`); when it is alive again the episode resets.

### Security rules

- **Whitelisted intents only.** Only `triage`, `revise`, `approve`, and `cancel` are accepted. Unknown kinds, invalid IDs, bad digests, mismatched `batch` fields, and feedback keys outside the batch's `feedback/` prefix are rejected and logged.
- **Fixed prompt templates.** Prompts are built in `intent/prompts.rs` from validated identifiers and spool keys only. Request, feedback, and draft content is never pasted into a prompt or an argument — leads read content from spool themselves.
- **No secrets in argv or child environments.** The spool token is read from `token_file` (preferred) or `token_env` and stays in the bridge process. Every child CLI process (`hc`, `herdr`) is spawned with `env_clear()` and receives only the configured `child_env_allow` variables plus explicit per-call variables (such as `OMH_RUN=<run>`), so bridge secrets like `token_env` are never inherited by child CLIs or leads.
- **Worktree confinement.** A run ID must be a single safe path component; `worktree_root` is canonicalized and the worktree must be its direct child, refusing any path escape. Git is run as `git -C <repo> worktree add <worktree_root>/<run> -b omh/<run>` (falling back to an existing branch).
- **Never auto-answers permission prompts.** A blocked lead is only logged for a human; the bridge never sends input to resolve a prompt.
- **Leads need the spool MCP.** The triage lead is launched as `claude` and its fixed prompt tells it to read requests over the spool MCP, so the repo's `.mcp.json` (or user-scope configuration) must define the `spool` server with a token that can read `{prefix}/requests/` and `{prefix}/batches/` (for feedback) — a single grant on `<root>/` covers every project (`lead` in `dev/spool.yaml`). Without it the triage lead cannot read the request documents.

## Limitations and not yet done

- **Outside Discord, bridge reports reach the conversation only on the requester's next turn.** weftline sessions belong to the plugin that created them, so `trigger` adds reports as background to the requester's next run instead of posting them on its own. The Discord bot owns its sessions and posts run cards right away.
- **Projects are fixed at start.** `DISCORD_PROJECTS` is read once; there is no command to see or change a channel's project.
- **Recovered `herdr` leads match by agent name** (`omh-<id>`), not labels, and health checks log problems rather than restarting leads.
