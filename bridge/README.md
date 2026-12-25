# omh-bridge

Optional integration between [weftline](../../weftline) and oh-my-herdr over a [spool](../../spool)
document store. It lives in the oh-my-herdr repository but is not part of the plugin: oh-my-herdr
never loads, imports or needs it. It is an external daemon plus one weftline front-end plugin that
share one protocol, and it talks to oh-my-herdr only through the `.omh/` contract.

```
Discord members ─▶ weftline core ─▶ omh_discord plugin (Discord bot · spool watcher · scribe MCP)
                                          │
                                          ▼
                                        spool ◀── omh-bridge (daemon) ──▶ .omh/ ──▶ oh-my-herdr leads (herdr / hc)
```

| Path | What it is |
| --- | --- |
| `PROTOCOL.md` | The v2 directory protocol in spool: projects, requests, intents, feedback, drafts, status, logs. The contract for both sides; change it and both sides together. |
| `daemon/` | `omh-bridge`, a Rust daemon: registers projects, mirrors `.omh/` into spool, runs disposable triage/revise leads, launches execution leads and keeps request states. |
| `docker/` | The `omh-weftline` image: weftline core plus the merged Discord + scribe plugin in one container (`Dockerfile`, bundled `weftline/weftline.yaml`, `entrypoint.py`, `test-image.sh`). |
| `weftline/` | The front-end plugin `omh_discord`: Discord bot, weftline client, spool watcher, side runs and scribe MCP server. See [`weftline/README.md`](weftline/README.md). |

spool and oh-my-herdr stay generic: spool knows nothing about this protocol, and oh-my-herdr only
exposes its `.omh/` contract (`events.jsonl`, `draft.md` and its digest, `.omh/approvals/<run>`,
`OMH_RUN`, `finished.json`; defined by
[`docs/external-contract.md`](../docs/external-contract.md), which is authoritative: follow it and
do not redefine it here). Everything that has to track both lives here, in `bridge/`.

All commands below run from this directory (`bridge/`).

## Install

A release (tag `bridge-vX.Y.Z`, see [Releasing](#releasing)) publishes two things:

| Where | What | Get it |
| --- | --- | --- |
| The herdr machine (repos, `hc` / `herdr`, Claude Code) | `omh-bridge`, one static binary | `omh-bridge-<version>-<target>.tar.gz` from the GitHub release (macOS arm64 / x86_64, Linux x86_64 / arm64) |
| The weftline machine (can be the same one) | weftline core plus the merged Discord + scribe plugin, one container | `docker pull ghcr.io/andyjjrt/omh-weftline:<version>` |

spool runs as its own container (`ghcr.io/lumewarp/spool`), anywhere both sides can reach;
`dev/spool.yaml` is a starting config with one token per role.

### The weftline container

```sh
docker run -d --name omh-weftline --restart unless-stopped -v omh-weftline-data:/data \
  -e LLM_BASE_URL=https://your-endpoint/v1 -e LLM_API_KEY=... -e LLM_DEFAULT_MODEL=... \
  -e SPOOL_URL=http://<spool-host>:8787 -e SPOOL_WEFTLINE_TOKEN=<spool token> \
  -e DISCORD_BOT_TOKEN=... -e DISCORD_ALLOWED_USERS=<id>,<id> \
  ghcr.io/andyjjrt/omh-weftline:<version>
```

Nothing about projects or channels goes in the container environment; bind them in Discord with
`/settings` (see below). The entrypoint checks the required settings before starting anything
(`SPOOL_URL`, `SPOOL_WEFTLINE_TOKEN`, `DISCORD_BOT_TOKEN`, `DISCORD_ALLOWED_USERS`; it generates
`SCRIBE_TOKEN` and `DISCORD_PLUGIN_TOKEN` per start when they are not set). It then starts two
processes: the merged plugin (`omh_discord`: Discord bot, weftline client, spool watcher, side runs
and the loopback scribe MCP server on `127.0.0.1:8790`) and waits for its MCP port, then weftline
core (port 8787) and waits for `/healthz`. The plugin connects and reconnects to weftline itself,
so this order cannot deadlock. If either process exits, the other is stopped and the container
exits, so use a restart policy.

`SCRIBE_TOKEN` and `DISCORD_PLUGIN_TOKEN` only connect processes inside the container and are
random per start unless set. Nothing outside the container needs port 8787 or 8790, so they need
not be published. Data is in `/data`: weftline's SQLite database and the plugin's state in
`/data/discord` (`DISCORD_STATE_DIR`). `SPOOL_ROOT` (default `omh`) is the spool root under which
every project lives; it may be multi-level (for example `omh/v2`), must match `spool_root` in the
bridge's `bridge.yaml`, and cannot be changed after projects are registered without clearing state
(see [Upgrading from 0.1](#upgrading-from-01-no-migration)).

#### Discord

1. In the Discord Developer Portal, create an application, add a bot, copy its token, and turn on
   the **Message Content** intent.
2. Invite it with the `bot` and `applications.commands` scopes and these permissions: View
   Channels, Send Messages, Send Messages in Threads, Read Message History, Attach Files. The bot
   registers `/plan` and `/settings` in each guild when it connects (and on joining a new guild);
   if the `applications.commands` scope is missing, the sync logs a warning and the commands do
   not appear, so re-invite the app with both scopes.
3. List who may use it in `DISCORD_ALLOWED_USERS`. Only those members may talk to the bot, use
   `/plan` or `/settings`, or press its buttons.

Mention the bot, or reply to it, in a channel bound to an active project. Answers stream into one
message with the scribe steps above them; one answer at a time per member and channel; a message
that is only `reset` (or `重置`, `新對話`, …) starts a new conversation. Each member has one
conversation per channel (session `discord/<guild>:<channel>:<user>`). An answer in progress
survives a restart of the container. The chat code is ported from
[rosetta](https://github.com/andyjjrt/rosetta)'s Discord bot. Messages in channels not bound to a
project, and from members not listed, are ignored.

**Binding a channel with `/settings`.** A channel belongs to at most one project and a project to
at most one channel:

- `/settings project:<name>` (listed member, server channel or a thread of one) binds the channel
  to project `<name>`. It writes `bindings.json` (`pending`) and `{root}/<name>/project.md` with
  `state: pending` and replies that the bridge is validating the project.
- The bridge resolves the project on its own machine under `projects_root`: `<projects_root>/<name>`
  must exist, be a git repository, and lie strictly inside `projects_root` after resolving
  symlinks (an existing `<name>-worktrees` directory too). It writes `state: ok` with the canonical
  repo path, or `state: error` with a short reason.
- The plugin watches `project.md`. On `ok` it enables the binding and announces success with the
  repo name in the channel; on `error` it clears the pending binding and announces the reason.
  Running `/settings project:<name>` again when `project.md` is `error` asks the bridge to validate
  it again; if it is already `ok`, the channel is bound immediately.
- If `<name>` is bound to another channel, the command is refused and names that channel: run
  `/settings clear` there first, or use `/settings project:<name> force:true` to move the binding.
- `/settings clear` removes the channel's binding (and cancels that project's queued side runs).
  `/settings` with no project shows the current binding.
- Re-binding or clearing only changes the plugin's bindings. The bridge keeps watching the project
  and does not delete spool data or stop runs already approved. Old cards stay in the old channel as
  history, but their buttons answer stale once the channel belongs to another project.

**Planning, drafts and approval.**

- **`/plan`** (listed member, bound channel or a thread of one) submits one triage intent
  containing every request of that channel's project that is not planned yet, whoever filed it. The
  bot replies in the channel with the submission and request IDs (an ephemeral reply when there is
  nothing to plan). With `requests: None`, the model can call `plan_submit` in chat when a member
  asks it to plan.
- The bridge opens a disposable triage lead. When a draft is mirrored, the bot posts a **draft
  card** in the bound channel: title, digest, covered requests, the draft (as `draft.md`) and
  **Approve**, **Request changes**, **Cancel** buttons. A side run posts a short draft summary
  under the card. A revised draft with a new digest updates the card, gives it new buttons and
  posts a new summary; the old buttons stop working.
- **Approve** files the approve intent with the card's digest. Once filed, the card shows
  `✅ 已核准（by <@user>）` with its buttons disabled, and a side run announces in the channel that
  the run is approved and that progress is in the CLI. After approval the plugin does not track
  the run: no running, alert or finished updates appear in Discord; use the CLI (`/omh`) for
  progress and closing.
- **Request changes** (before approval) asks for confirmation of what to change through a
  persistent side run: the model asks the member what to change and files `run_revise`; a
  disposable revise lead updates the draft.
- **Cancel** (before approval) asks for confirmation (ephemeral, tied to the card's digest and
  valid 15 minutes) and files a cancel intent; the card then shows `🛑 已取消（by <@user>）` with
  buttons disabled. Approved runs cannot be cancelled from Discord; close them in the CLI.
- Any listed member may press a card's buttons, in a channel currently bound to the card's
  project. The model has no approve or cancel tool, so nothing it reads (a draft, a quoted
  message) can approve or cancel.
- The bot also announces failed or timed-out planning submissions and requests that no draft
  covered (returned to unplanned) in the channel via side runs. Side runs are persisted
  (`side-runs.json`), queued while weftline is busy, and retried after outages.

The bundled config is `docker/weftline/weftline.yaml`. To change it (another model, more tools),
mount your own directory over `/etc/weftline` and keep the scribe tool server
(`http://127.0.0.1:8790/mcp`), the discord plugin (`allow: [trigger, subscribe]`), and the discord
agent's `bind` of `session_id` and `project`. There is no hook block. Set `WEFTLINE_PORT` if you
change the listen port. `docker run ... ghcr.io/andyjjrt/omh-weftline:<version> --check` validates a
config without starting anything.

### omh-bridge

Put the binary on the herdr machine's `PATH`, write a `bridge.yaml` (see
[Configuration](#configuration-bridgeyaml)), and run it, preferably in a Herdr app pane so leads
open in its tabs:

```sh
omh-bridge run --config bridge.yaml
```

Leads read requests and feedback over the spool MCP, so register spool with Claude Code on that
machine (`claude mcp add --transport http spool http://<spool-host>:8787/mcp --header "Authorization: Bearer <lead token>" --scope user`)
and add that host to spool's `allowed_hosts`. The lead token needs read access under `{root}/`
(`dev/spool.yaml` shows one token per role).

Or build it from source: `cargo install --locked --git https://github.com/andyjjrt/oh-my-herdr omh-bridge`
(Rust 1.99.1+). Version 0.2.0 is the v2 protocol and is not compatible with 0.1.x data or config;
see [Upgrading from 0.1](#upgrading-from-01-no-migration).

## Build and test

The bridge depends on `spool-client` (and, for its integration tests, `spool`) pinned to a spool
release tag in `Cargo.toml`; `Cargo.toml` shows how to patch them to a local `../../spool`
checkout. The plugin tests (`make plugin-test`) need `../../spool` built and `../../weftline` (for
the `weftline-plugin` client) beside oh-my-herdr.

```sh
cargo build --release
cargo test --workspace
```

`make test` runs the same workspace tests; `make plugin-test` runs the Python tests against a
local spool; `make e2e` runs the herdr-core end-to-end test when you set `OMH_BRIDGE_E2E=1`; `make
image` and `make image-test` build and smoke-test the container image.

The Rust tests use fake `hc` / `herdr` CLIs and cover config validation, project registration path
safety, `status.md` parsing, quote-safe frontmatter, the request state machine, disposable
triage/revise lead settling, approval replay, cancelling unapproved drafts, and the v2 fixes
(replay never resends a prompt; a queued run revised before launch returns to `draft`; `unbound`
clears a lead; an unparsable `status.md` keeps the last good cache; log failures do not drop state
updates).

`daemon/tests/e2e_hc.rs` also runs the bridge end to end against a **real herdr-core server**:
spool, the mirror / intent / health loops, `hc run` / `get` / `send` / `kill` / `ls --label`, git
worktrees and `.omh/` files are all real, and only the lead is fake.
`daemon/tests/support/fake_lead.py` (Python 3.9+, no model, no quota) stands in for `claude` +
oh-my-herdr: it reports its status to hc with OSC 7501 (`ESC ] 7501 ; state=idle BEL`, extra
fields joined with `:` as in `kind=permission:state=blocked`), answers the v2 triage prompt by
writing a draft with a `covers:` line, answers the revise prompt, and as an execution lead started
with `OMH_RUN=<run>` writes `lead.json` and claims the approval drop file the way oh-my-herdr's
`pollApprovals` does (approving a matching digest and moving `draft.md` to `plan.md`, rejecting a
bad one). It is skipped unless you ask for it:

```sh
OMH_BRIDGE_E2E=1 cargo test -p omh-bridge --test e2e_hc -- --nocapture
```

The herdr backend has no such test: `herdr agent start --kind claude` needs the real agent.

`make plugin-test` runs `uv run weftline/tests/test_scribe_ops.py` (scribe operations, bindings,
MCP server and config against a real local spool server) and the Discord front end's pytest suite
in `weftline/tests/discord/` (bindings, `/settings`, `/plan`, cards, buttons, side runs, spool
watching, weftline client; Discord and weftline are mocked). `make image-test` builds the image as
`omh-weftline:dev` and runs `docker/test-image.sh` against a real spool container: config check,
Discord settings refused before start, two-process startup with the image's real MCP server in
the plugin slot, `/mcp` reachable with bearer auth, a request written into spool, a run of the
`discord` agent through the image's weftline client, plugin module imports, and clean stop; no
Discord connection is made.

## Releasing

Version 0.2.0 is the v2 protocol and is incompatible with earlier `bridge-v*` releases (no
migration; see below). Set the version in `Cargo.toml` (`[workspace.package]`), commit, and push a
tag `bridge-vX.Y.Z` (`bridge-vX.Y.Z-rc.1` for a pre-release).
`.github/workflows/bridge-release.yml` checks the tag against `Cargo.toml`, runs the Rust and
plugin tests, builds the four binaries, smoke-tests the image, pushes
`ghcr.io/<owner>/omh-weftline:X.Y.Z` (and `latest` unless it is a pre-release) for amd64 and arm64,
and creates the GitHub release. The pinned versions of the other projects are the spool tag in
`Cargo.toml` (also the spool image the smoke test uses) and `ARG WEFTLINE_VERSION` in
`docker/Dockerfile` (the weftline image and Python client); bump them there.

## Compatibility

| Component | Required |
| --- | --- |
| spool | the tag pinned in `Cargo.toml` (`v0.1.0`) |
| oh-my-herdr | this checkout, 0.5.2 or later (`.omh/events.jsonl`, approval drop files, `OMH_RUN`, `finished.json`) |
| weftline | 0.1.1 or later (plugin protocol `/plugin/v1`); the image ships `ARG WEFTLINE_VERSION` (`0.1.2`) |

Bridge 0.2.0 uses the v2 [directory protocol](PROTOCOL.md) and does not read 0.1 data or accept
0.1 configuration. It is intended for a clean cutover; see the next section.

## Bridge (`daemon/`)

### Configuration (`bridge.yaml`)

```yaml
spool_url: http://127.0.0.1:8787
token_env: SPOOL_BRIDGE_TOKEN     # or token_file: /path/to/token (preferred)
spool_root: omh                   # optional; keys live at {spool_root}/{project}/...
projects_root: /Users/me/repos    # required; every Discord-registered project is under this dir
backend: auto                     # auto | herdr | hc
max_parallel: 2                   # active execution runs per project
max_triage_parallel: 2            # active disposable triage + revise leads per project
triage_timeout_secs: 900          # execution timeout for disposable triage/revise leads
state_dir: ./bridge-state
# Optional overrides:
# lead_command: [claude]
# child_env_allow: [PATH, HOME, ...]   # see the table below for the default list
```

Run it with:

```sh
omh-bridge run --config bridge.yaml
```

| Field | Default | What it does |
| --- | --- | --- |
| `spool_url` | required | Base URL of the spool server (`http://` or `https://`). |
| `token_env` **or** `token_file` | required (one only) | Where the spool bearer token comes from: the name of an environment variable, or a file whose trimmed content is the token (`token_file` is preferred so the token is not even in the bridge's own environment). The token is kept in memory, never passed on a command line, and never forwarded to child processes (`token_env` is rejected if it matches `child_env_allow`). |
| `spool_root` | `omh` | Root prefix under which every project lives: `{spool_root}/{project}/`. May be multi-level (e.g. `omh/v2`); non-empty, no leading or trailing `/`, no `//`, every segment matches the ID rule (not `.` or `..`). Must match the plugin's `SPOOL_ROOT`. |
| `projects_root` | required | Existing directory, canonicalized at startup and on every registration. A Discord-registered project `<name>` is `<projects_root>/<name>`, with worktrees in `<projects_root>/<name>-worktrees`. |
| `state_dir` | required | Local directory for each project's `.omh/events.jsonl` tailer state (`<project>.events.json`). |
| `backend` | `auto` | How leads are launched and addressed: `auto`, `hc`, or `herdr` (see below). |
| `max_parallel` | `2` | Maximum active execution runs per project (`approved`, `running`, or `alert`); further approvals are queued. Must be greater than 0. |
| `max_triage_parallel` | `2` | Maximum simultaneous disposable triage and revise leads per project, separate from `max_parallel`. Must be greater than 0. |
| `triage_timeout_secs` | `900` | Execution timeout (seconds) for disposable triage and revise leads. Must be greater than 0. |
| `lead_command` | `[claude]` | Program and arguments the `hc` backend runs as a lead (after `env OMH_RUN=<run>` for revise and execution leads). Change it only for testing, e.g. `[python3, -I, daemon/tests/support/fake_lead.py]`; the `herdr` backend always starts `claude`. |
| `child_env_allow` | `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LC_*`, `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, `XDG_CACHE_HOME`, `OMH_DIR`, `CLAUDE_CONFIG_DIR`, `HERDR_*`, `HC_*` | Allowlist of environment variable names (or `PREFIX*` patterns) forwarded from the bridge process to child CLI processes (`hc`, `herdr`) after `env_clear()`. Bare `*` is rejected and `token_env` must not match. |

`projects:` no longer exists and unknown fields are rejected. These settings that run programs or
touch credentials (`projects_root`, `spool_root`, `lead_command`, `child_env_allow`, `backend`,
`token_*`, `max_parallel`, `max_triage_parallel`) can only be changed in `bridge.yaml` on the
bridge machine, never from Discord.

### Managing projects (`project.md` and `/settings`)

The bridge has no static project list. It scans `{spool_root}/*/project.md` at startup and watches
spool for changes, starting and stopping a project's mirror, intent and health loops as
registrations become `ok` (or stop being watched when a registration fails).

- `project.md` is created by the plugin with `state: pending` and the project name, and written
  back by the bridge with `state: ok` (plus the canonical `repo`) or `state: error` (plus a short
  reason). `pending` is validated on every change; see
  [`PROTOCOL.md`](PROTOCOL.md#project-registration) for the full schema.
- A project name and the `name` in `project.md` must match: `^[A-Za-z0-9._-]{1,80}$`, not `.` or
  `..`.
- The bridge resolves paths only on its own machine. `<projects_root>/<name>` must exist, and
  after resolving symlinks it must stay strictly inside the canonical `projects_root` (the same
  check applies to `<name>-worktrees`). It must be a git repository (`.git` plus `git -C <repo>
  rev-parse --git-common-dir`).
- On success the bridge derives `repo = <canonical repo>`, `worktree_root =
  <projects_root>/<name>-worktrees`, and spool prefix `<spool_root>/<name>`.
- Unbinding a channel in Discord only changes the plugin's `bindings.json`; it never deletes spool
  data or stops runs. The bridge keeps watching every project whose `project.md` is `ok`.

### Backends

- `hc` — launches Claude Code leads with `hc run --bg --outlive-parent --cwd <dir> --name
  omh-<name> --label ... -- [env OMH_RUN=<run>] <lead_command>` (default `claude`), addresses them
  as `hc:<address>`, polls `hc get --json` to wait for readiness (60 s timeout), sends prompts with
  `hc send`, closes with `hc kill` + `hc rm`, and recovers leads with `hc ls --label ...`. Labels
  are `bridge=omh`, `project=<name>`, plus `role=triage`, `submission=<ulid>` for triage leads;
  `role=revise`, `run=<run>`, `intent=<ulid>` for revise leads; and `role=exec`, `run=<run>` for
  execution leads. Triage leads run unbound in the project repo; revise leads run bound with
  `OMH_RUN=<run>` in the project repo; execution leads run bound with `OMH_RUN=<run>` in
  `<worktree_root>/<run>`.
  **Herdr app:** when the bridge itself runs in a Herdr app pane (`$HC_TERMINAL_ID` names a
  terminal carrying `herdr.space`), each lead also gets `herdr.space=<that space>` and
  `herdr.tab=tbomhb<key>w<n>` (`<key>` is oh-my-herdr's FNV-1a `pathKey` of the project code; up to
  4 live leads per tab, then `w2`, `w3`, …), so the app shows leads in their own tabs and
  oh-my-herdr places each lead's workers in the same space. Outside the app (no `$HC_TERMINAL_ID`,
  or no `herdr.space` label) leads are plain hc terminals. Placement is best effort: if `hc get` /
  `hc ls` fails, the lead starts without tab labels and a warning is logged.
- `herdr` — creates a workspace and starts a `claude` agent with `herdr workspace create` /
  `herdr agent start`, addresses it by pane ID, waits with `herdr agent wait --until
  idle/done/blocked`, sends prompts with `herdr agent prompt`, closes with `herdr pane close`, and
  recovers leads by agent name (`omh-<name>`; herdr has no labels).
- `auto` (default) — probes `hc ls --json`, otherwise `herdr pane list`; if neither is reachable
  the bridge exits with an error.

No HTTP health endpoint of its own: health is the lead-status loop described below, plus spool's
`GET /healthz`.

### Lifecycle

1. **Registry.** The bridge scans `{spool_root}/*/project.md` at startup, then long-polls spool
   events for `project.md` keys. Each `pending` registration is validated and CAS-written to `ok`
   or `error`; a project that becomes `ok` gets its mirror, intent and health loops, and every
   `ok` project keeps running independently of Discord bindings.
2. **Mirror.** The bridge tails the project's `.omh/events.jsonl` from a persisted byte offset and
   inode (`<state_dir>/<project>.events.json`), tolerating partial trailing lines and resetting on
   truncation or file replacement. Events are processed **one at a time**, and the tail state
   file is updated atomically (temp file + `fsync` + rename + directory `fsync`) only **after**
   each event is fully applied.
   - **At-least-once and deduplication:** a handler error (for example a transient spool 5xx or an
     unparsable `status.md`) stops the tick before that event, and the mirror retries with
     exponential backoff (up to 30 s). Replaying the same events is safe: draft mirror puts and
     `status.md` updates are idempotent, and lifecycle log entries use deterministic keys
     (`log/ev-<offset>-<hash>.md`) with `If-None-Match: *` so replays are no-ops.
   - **Validation and lookup:** run IDs are validated before any path or spool key is built;
     invalid events and malformed JSONL lines are logged and skipped. A run's submission and
     request coverage are looked up from `status.md` and its cache; an unparsable `status.md` is
     logged and skipped without overwriting, keeping the last good mapping cache.
   - **Drafts:** on a `draft` event the bridge reads `.omh/runs/<run>/draft.md`, recomputes the
     8-hex FNV-1a digest, parses the `covers:` line, writes
     `{spool_root}/{project}/drafts/<run>.md` with frontmatter (`run`, `digest`, `covers`,
     `submission`, `updated_at`), and updates `status.md`: the run becomes `draft` (or stays
     `revising` while a revise lead is alive), a first coverage moves a `submitted` request to
     `in_draft` with its run, and a revised draft that dropped a request from `covers:` returns it
     to `unplanned`. If a `draft` event arrives for a `queued` run with a new digest, the run
     returns to `draft` and its queued approval digest is cleared.
   - **Lifecycle events:** `approved`, `approval_rejected`, `bound`, `unbound`, `wave_settled`,
     `alert`, `blocked_report`, `finished` and `closed` update the run in `status.md` and write a
     log entry. `unbound` clears the execution lead; `blocked_report` is logged for a human.
     `approved` moves the run's `in_draft` requests to `approved`; `finished` (or `closed` when
     `finished.json` exists) moves them to `done`; `closed` without a prior `finished` event and
     without `.omh/runs/<run>/finished.json` returns them to `unplanned`.
3. **Triage.** A `triage` intent starts one disposable triage lead in the project repo (labels
   `role=triage`, `submission=<ulid>`; no `OMH_RUN`). Before the prompt is sent, the bridge
   records `submissions.<ulid>` (`state: drafting`, lead, accepted request IDs) together with the
   intent ULID in `processed_intents` in one CAS update of `status.md`; only then does it send the
   fixed prompt naming the spool prefix and request IDs. The lead reads the requests over the spool
   MCP and drafts with `omh_status draft` and a `covers:` line. The health loop closes the lead
   when it is idle (two consecutive `Idle`/`Done` checks about 5 s apart, after it entered
   `Working`, a 10 s grace period passed, or a draft from its session was seen), on timeout
   (`triage_timeout_secs`), after 5 minutes `Blocked`, or when
   it is `Gone`. Settling writes `submissions.<ulid>.state = done` with `uncovered` (requests
   returned to `unplanned`) or `failed` with `reason` (all its `submitted` requests returned to
   `unplanned`). A triage whose request list has nothing eligible is recorded `failed` without a
   lead. At most `max_triage_parallel` triage and revise leads run per project at once.
4. **Revise.** A `revise` intent starts one disposable revise lead bound with `OMH_RUN=<run>` in
   the project repo (labels `role=revise`, `run=<run>`, `intent=<ulid>`). The same
   record-before-send CAS writes `runs.<run>.revise_lead`, `state: revising` and the processed
   ULID before the prompt names the run and feedback key. The lead reads the feedback over spool
   MCP and updates the draft with `omh_status draft` (no `name`: the `OMH_RUN` binding selects the
   run). On idle, timeout or `Gone` the bridge closes it, clears `revise_lead` and returns the run
   to `draft`; the new draft event updates the card and request states through the mirror.
   Revisions are accepted only for unapproved drafts (`draft` or `approval_rejected`).
5. **Approve.** An `approve` intent is checked against `.omh/runs/<run>/draft.md` and its digest.
   If a revise lead is still alive for the run, the bridge waits for it to close (or closes it) or
   rejects the intent; an approval file is never dropped while a revise lead is alive (such a lead
   is bound with `OMH_RUN=<run>` and would claim the file itself). If the project already has
   `max_parallel` active execution runs (`approved`, `running`, `alert`), or the draft's `owns:`
   lines overlap an active run's, the run is marked `queued` with `approved_digest`; queued runs
   are re-checked (draft still present with the same digest) before launch, and a queued run whose
   draft changes returns to `draft`. Otherwise the bridge records `launching`, worktree and
   digest, creates or reuses a git worktree at `<worktree_root>/<run>` on branch `omh/<run>`,
   starts an execution lead there with `OMH_RUN=<run>` and labels `role=exec`, `run=<run>`, waits
   for it to be ready and for `.omh/runs/<run>/lead.json` to name its exact address and canonical
   worktree root (not a `bound` event: an `OMH_RUN` session does not log one), and only then writes
   `.omh/approvals/<run>` (temp file + rename) if no revise lead is alive and the draft digest
   still matches. `status.md` becomes `approved` with the lead address and digest. The execution
   lead claims the approval file and logs `approved` (which moves the requests to `approved`);
   replays from `launching` find the existing lead via labels instead of starting another.
6. **Cancel.** A `cancel` intent requires `run` and works only while the run is an unapproved draft
   (`draft`, `revising`, `approval_rejected`, or `queued` before `plan.md` exists): it closes any
   revise lead, marks the run `cancelled` (if `draft.md` exists) and returns the run's `in_draft`
   requests to `unplanned`. A cancel for an approved, launching, running or terminal run is
   rejected and logged; approved runs are closed in the CLI.
7. **Restart recovery.** At startup the bridge rescans `project.md` and each `ok` project's
   `intent/` keys, processes valid ULIDs not in `processed_intents` and above the validated
   `intent_cursor` watermark (non-ULID filenames are ignored), drains queued approvals, and calls
   `backend.find({bridge: omh, project: <name>})`: orphan triage/revise leads not recorded in
   `status.md` are closed and recorded live leads are handed to the health loop. The mirror
   resumes from its persisted offset/inode. Replays are safe: a triage or revise dispatch is
   recorded in `status.md` before its prompt is sent, so a crash after that write never resends
   the prompt (a lead that never got its prompt simply becomes idle and is settled with its
   requests uncovered). Intent IDs are tracked individually in `processed_intents`, pruned behind
   `intent_cursor` (7 days or 512 entries, never past a pending older intent).
8. **Health and request states.** Every 5 seconds per project the health loop settles disposable
   triage and revise leads (idle, timeout, blocked, `Gone`) and checks execution leads (`Gone`
   marks the run `gone`, frees a `max_parallel` slot and drains queued approvals; it does not
   return requests). Request states live in `status.md` `requests`; see
   [`PROTOCOL.md`](PROTOCOL.md#request-states) for every transition. Requests return to
   `unplanned` only when a draft is cancelled, a revised draft drops them from `covers:`, triage
   ends `done` without covering them or `failed`, or an approved run is closed without a prior
   `finished` event and without `finished.json`. `deferred` and `rejected` are manual markings
   (`status.md` with CAS) that survive mirror updates.

### Security rules

- **Whitelisted intents only.** Only `triage`, `revise`, `approve`, and `cancel` are accepted.
  Unknown kinds, invalid IDs, bad digests, bad feedback keys and invalid fields are rejected,
  logged and marked processed.
- **No paths from Discord.** A project is only a validated name; the bridge resolves it under
  `projects_root`, canonicalizes symlinks (repo and `<name>-worktrees`), requires a git repository
  and runs agents only there. `projects_root`, backends and tokens stay in `bridge.yaml`.
- **Fixed prompt templates.** Prompts are built in `intent/prompts.rs` from validated identifiers
  and spool keys only. Request, feedback and draft content is never pasted into a prompt or an
  argument — leads read content from spool themselves.
- **No secrets in argv or child environments.** The spool token is read from `token_file`
  (preferred) or `token_env` and stays in the bridge process. Every child CLI process (`hc`,
  `herdr`) is spawned with `env_clear()` and receives only the configured `child_env_allow`
  variables plus explicit per-call variables (such as `OMH_RUN=<run>`), so bridge secrets like
  `token_env` are never inherited by child CLIs or leads.
- **Worktree confinement.** A run ID is a single safe path component; `worktree_root` is a direct
  child of the canonical `projects_root`, and the worktree is the direct child `<worktree_root>/<run>`.
  Git is run as `git -C <repo> worktree add <worktree_root>/<run> -b omh/<run>` (falling back to
  an existing branch).
- **No approval race with revise.** The approval drop file is only written after no revise lead
  is alive, an execution lead started with `OMH_RUN=<run>` has written `lead.json` naming its own
  address and worktree, and the draft digest still matches.
- **Never auto-answers permission prompts.** A blocked lead is only logged for a human; the bridge
  never sends input to resolve a prompt.
- **Leads need the spool MCP.** Triage and revise leads read requests and feedback over the spool
  MCP with the lead token (read on `{root}/` covers every project), so register the spool server
  with Claude Code on the bridge machine (`lead` in `dev/spool.yaml` is a starting token).

## Upgrading from 0.1 (no migration)

Bridge 0.2.0 is the v2 protocol. There is no automatic migration from the earlier `bridge-v0.1.x`
releases; it is a clean cutover, and a 0.2 bridge and plugin must not share a spool root or project
prefix with 0.1.

1. Let runs that are still going in the CLI finish or close them (`/omh close <run> force`).
2. Use a new `spool_root` (for example `omh-v2`) or clear the old project data under the old
   prefix (the old `batches/` keys and `coverage.md` files).
3. Start `omh-bridge` 0.2.0 with a v2 `bridge.yaml`: remove `projects:`, add the required
   `projects_root` (and optionally `spool_root`, `max_triage_parallel`, `triage_timeout_secs`).
   Old configs with `projects:` are rejected.
4. Start the new `omh-weftline` image with a fresh `DISCORD_STATE_DIR` (or clear the old
   `cards.json`, `spool.json` and `pending-runs.json`, plus `bindings.json` and `side-runs.json`
   when present), then bind channels with `/settings project:<name>`.
5. Update any mounted `weftline.yaml` and prompt overrides: remove the `hook:run.before` hook and
   `agents.discord.hooks` block, keep `plugins.discord.allow: [trigger, subscribe]`, and rename
   `scribe.batch_open` → `scribe.plan_submit` and `scribe.batch_status` → `scribe.project_status`.
   The merged container starts two processes (`weftline` and the plugin) instead of three;
   `make plugin-scribe`, `scribe.py` and `trigger.py` are gone, and the background `omh` report
   hook is removed in favour of side runs.

Also removed or changed in 0.2:

- **Spool layout:** the `batches/{batch}/` layer, `coverage.md`, the `decisions` map and whole-batch
  cancel are gone; keys live directly under `{root}/{project}/`, request states live in
  `status.md` `requests`, and `cancel` requires `run` and only applies to unapproved drafts.
- **Discord settings:** `DISCORD_PROJECTS` is ignored and `SCRIBE_PROJECTS` no longer exists; use
  `/settings project:<name>` (1:1 channel ↔ project).
- **Container:** `DISCORD_PROJECTS` is no longer read by the entrypoint, there is no headless
  `SCRIBE_PROJECTS` mode, and the bundled config no longer has a `run.before` hook.
- **Card behaviour:** after approval, buttons are disabled and a side run points to the CLI; the
  plugin no longer shows running/alert/finished states or cancels running runs, and the model's
  tool names changed (`batch_open` → `plan_submit`, `batch_status` → `project_status`).

## Limitations and not yet done

- **Idle detection is timing-based.** Disposable triage and revise leads are closed after two
  consecutive `Idle`/`Done` checks about 5 s apart (once the lead has worked for 10 s or a draft
  from its session was seen), with a 15-minute timeout (`triage_timeout_secs: 900`) and a 5-minute
  `Blocked` limit.
  Adjust `triage_timeout_secs` in `bridge.yaml` if hc/herdr report lead state slowly.
- **An execution lead that goes `gone` does not return its requests.** The run is marked `gone`
  and frees a `max_parallel` slot, but its requests stay `approved` until the run is closed in the
  CLI (`/omh close <run> force`); the resulting `closed` event without `finished.json` then returns
  them to `unplanned`.
- **After approval Discord does not track the run.** Progress, alerts and closing are in the CLI
  (`/omh`); side runs only announce that the run was approved, or failures and uncovered requests
  before approval.
- **Recovered `herdr` leads match by agent name** (`omh-triage-…`, `omh-revise-…`, `omh-<run>`),
  not labels, and health checks log problems rather than restarting leads. herdr names carry no
  project, so on `herdr` the startup sweep does not close unrecorded (orphan) triage or revise
  leads: close them by hand.
- **Side runs are owned by a member session**: the `/plan` invoker for the submission or project
  when known, otherwise the member who ran `/settings` for the project (`bindings.json`
  `bound_by`).
- **No data migration from 0.1**; see [Upgrading from 0.1](#upgrading-from-01-no-migration).
