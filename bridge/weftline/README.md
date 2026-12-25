# weftline plugin: `omh_discord`

`omh_discord` is the front-end plugin for the omh bridge: one weftline plugin and one Python
process that combines the Discord bot, the weftline client, the spool watcher, the side-run queue
and the `tools.scribe` MCP server. It speaks the v2 [directory protocol](../PROTOCOL.md) over
spool; see [the bridge README](../README.md) for the bridge side.

Start it with `make plugin-discord` in development, or `python -m omh_discord` (the thin entry
`weftline/discord_bot.py` calls `omh_discord.__main__.main()`).

## Layout

| Module | What it is |
| --- | --- |
| `omh_discord/__main__.py` | One asyncio loop: the MCP server (`create_uvicorn_server`), `OmhBot` (Discord, weftline client, spool watcher, side-run loop), and clean shutdown. |
| `omh_discord/config.py` | Environment settings (`load_settings`). |
| `omh_discord/bindings.py` | Durable strict 1:1 channel ↔ project bindings (`bindings.json`), states `pending` / `ok`. |
| `omh_discord/scribe_ops.py` | Pure async spool operations following `PROTOCOL.md` (`request_add`, `request_list`, `plan_submit`, `project_status`, `run_revise`, `run_approve`, `run_cancel`, `project_register`), returning dataclasses. |
| `omh_discord/mcp_server.py` | Loopback MCP HTTP server exposing the five model-facing tools, with bearer auth and loopback/host validation. |
| `omh_discord/spool_watch.py` | Long-polls spool events under `{root}/`; handles `drafts/{run}.md`, `status.md` (`submissions` only) and `project.md` for bound projects, backfilling drafts and registrations on first start or a lost cursor. |
| `omh_discord/side_runs.py` | Persistent `SideRunQueue` (`side-runs.json`) for draft summaries, approval notices, failure/uncovered notices, registration results and Request changes prompts. |
| `omh_discord/cards.py` | Draft-only cards and button keys (`cards.json`): Approve, Request changes, Cancel; digest-bound expiring cancel-confirm keys; approved/cancelled cards disable their buttons. |
| `omh_discord/bot.py` | Discord commands `/plan` and `/settings`, messages, buttons and side-run dispatch. |
| `omh_discord/runs.py` | Weftline plugin protocol client (`WeftlineRuns`, `RunRequest`, `RunHandle`). |
| `omh_discord/pending.py`, `render.py`, `answers.py`, `events.py`, `message.py` | Chat core ported from [rosetta](https://github.com/andyjjrt/rosetta)'s `rosetta/chat/`; keep these close to rosetta so fixes carry over. |
| `omh_discord/steps.py` | Step labels for the five scribe tools (every tool of `agents.discord` needs one). |

## What it does

### Chat

- A mention of the bot or a reply to it from a member in `DISCORD_ALLOWED_USERS`, in a channel
  bound (`ok`) to a project (or a thread of one), becomes a run of the `discord` agent in session
  `discord/<guild>:<channel>:<user>` with the channel's project in its context.
- Answers stream into one Discord message with Scribe steps above them; one answer at a time per
  member and channel. A message that is only `reset` (or `重置`, `新對話`, …) starts a new
  conversation. An answer in progress survives a restart (`pending-runs.json`).
- Messages in unbound channels, and from members not in `DISCORD_ALLOWED_USERS`, are ignored.

### Binding channels (`/settings`)

- `/settings project:<name>` (listed members, guild channels or threads of one; a thread resolves
  to its parent channel):
  - 1:1 conflict check: if `<name>` is bound to another channel, it is refused and names that
    channel; run `/settings clear` there first, or pass `force:true` to move the binding.
  - Calls `project_register`, which creates `{root}/{name}/project.md` with `state: pending` (or
    CAS-updates an `error` back to `pending`; an `ok` one is reused as is) and records
    `bindings.json` as `pending`. `force:true` only moves the binding; it does not re-validate.
  - The bridge validates the project on its own machine under `projects_root` (existing git repo,
    inside `projects_root` after symlinks) and writes `ok` with the repo path or `error` with a
    reason. `spool_watch.py` picks up the change: `ok` enables the channel binding and announces
    success (repo name) in the channel via a side run; `error` clears the pending binding and
    announces the reason.
  - If `project.md` is already `ok`, the binding is enabled at once and the channel is told so.
- `/settings clear` removes the channel's binding and cancels that project's queued side runs.
  `/settings` with no arguments shows the channel's current binding.
- Re-binding or clearing never deletes spool data or stops runs already approved; old cards keep
  their history but their buttons answer stale (`STALE_REPLY`) once the channel belongs to another
  project.

### Planning, cards and side runs

- `/plan` (listed members, bound channel or thread) calls `scribe_ops.plan_submit` for every
  unplanned request of the project and replies in the channel with the submission ID and request
  IDs (an ephemeral reply when there is nothing to plan). The model can also call `plan_submit`
  in chat when asked.
- When the bridge mirrors a new `drafts/{run}.md`, the plugin posts (or updates) a **draft card**
  in the bound channel: title, digest, covered requests, the draft and **Approve**, **Request
  changes**, **Cancel** buttons. A draft summary side run replies under the card. A new digest
  updates the card and queues a new summary.
- **Approve** files `run_approve` with the card's digest, after deferring the interaction; once
  filed, the card shows `✅ 已核准（by <@user>）` with buttons disabled and a side run tells the
  channel that the run is approved and progress is in the CLI. The plugin does not track the run
  after approval.
- **Request changes** defers, then queues a persistent `[omh button]` side run; the model asks
  what to change and files `run_revise` with feedback. A disposable revise lead updates the
  draft; the changed draft arrives through `drafts/{run}.md` as above.
- **Cancel** asks for confirmation (ephemeral key bound to the card digest, valid 15 minutes),
  files `run_cancel`, then marks the card `🛑 已取消（by <@user>）` with buttons disabled. It only
  works on unapproved drafts; approved runs are closed in the CLI.
- Side runs (`SideRunQueue`, `when_busy: "queue"`) cover draft summaries, approval notices,
  planning failed/timeout notices, uncovered-request notices, `/settings` registration results
  and Request changes. They belong to the session of the member who ran `/plan` for the
  submission or project, otherwise the member who ran `/settings` (`bound_by`). Each item has a
  ULID `request_id` (`side-<ulid>`), starts only after being
  recorded as attempted, retries with per-item backoff after weftline outages, attaches to an
  existing run on `duplicate`, and treats `conflict`/`invalid` as terminal. A draft summary waits
  until its card has been posted.
- The model has no approve, cancel or register tool; those are called directly by the buttons and
  `/settings`.

### MCP tools

`mcp_server.py` listens on `SCRIBE_HOST:SCRIBE_PORT` (default `127.0.0.1:8790`) at `/mcp`.
When `SCRIBE_TOKEN` is set, requests must carry `Authorization: Bearer <token>`; a non-loopback
`SCRIBE_HOST` requires it. Only these five tools are exposed:

| Tool | Replay | What it does |
| --- | --- | --- |
| `request_add` | `unsafe` | Files a new request document and returns `Created request '<id>'`. |
| `request_list` | `safe` | Lists saved requests with their states. |
| `plan_submit` | `unsafe` | Submits a triage intent for the given request IDs, or all unplanned requests when `requests` is omitted. |
| `project_status` | `safe` | Summarises a project's requests, submissions and mirrored drafts. |
| `run_revise` | `unsafe` | Writes feedback to `feedback/` and submits a `revise` intent for an unapproved draft run. |

Every tool takes `session_id` and `project`; `weftline.yaml` binds them to
`core.session_id` and `discord.project`, so the model chooses neither. The project must be bound
and `ok` in `bindings.json`. `run_approve`, `run_cancel` and `project_register` are not exposed.

## Environment

| Variable | Default | Description |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | required | Discord bot token (Message Content intent on). |
| `DISCORD_ALLOWED_USERS` | required | Comma-separated Discord user IDs that may use the bot, `/plan`, `/settings` and buttons. |
| `WEFTLINE_URL` | `ws://127.0.0.1:8787/plugin/v1` | Weftline core plugin WebSocket endpoint. |
| `DISCORD_PLUGIN_TOKEN` | required | Must match `plugins.discord.token` in `weftline.yaml`. |
| `DISCORD_PLUGIN` / `DISCORD_AGENT` | `discord` / `discord` | Plugin and agent names in `weftline.yaml`. |
| `SPOOL_URL` | `http://127.0.0.1:8787` | Base URL of the spool server. |
| `SPOOL_WEFTLINE_TOKEN` | required | Spool bearer token with read and write on `<SPOOL_ROOT>/`; one grant covers every project. |
| `SPOOL_ROOT` | `omh` | Spool root that holds the projects: keys are `<SPOOL_ROOT>/<project>/…`. May be multi-level (e.g. `a/b`); non-empty, no leading/trailing `/`, no `//`, every segment matches `[A-Za-z0-9._-]{1,80}` and is not `.` or `..`. Must match the bridge's `spool_root`. |
| `SCRIBE_HOST` | `127.0.0.1` | MCP listen host (`0.0.0.0` in `make plugin-discord` so the dev container can reach it). |
| `SCRIBE_PORT` | `8790` | MCP listen port; must match `tools.scribe.url`. |
| `SCRIBE_TOKEN` | none | Bearer token for `/mcp`; required when `SCRIBE_HOST` is not a loopback address; must match `tools.scribe.token`. |
| `DISCORD_STATE_DIR` | `./.omh-discord` | Local state directory (`/data/discord` in the image). |

## State files

All live in `DISCORD_STATE_DIR` and are written atomically; corrupt `bindings.json` / `cards.json`
files are renamed aside (`*.corrupt.<ns>`) instead of crashing startup.

| File | Contents |
| --- | --- |
| `bindings.json` | 1:1 channel ↔ project bindings: channel ID, project, `state` (`pending` / `ok`), `bound_by`, `updated_at`. |
| `cards.json` | Draft cards (project, run, digest, covers, draft text, message ID, state) and button keys. |
| `side-runs.json` | Side-run queue items with attempts and `next_retry_at`. |
| `pending-runs.json` | Answers in progress across restarts. |
| `spool-watch.json` | Spool watch cursor and the last `/plan` invoker per submission. |

## Dev flow

Add `DISCORD_BOT_TOKEN` and `DISCORD_ALLOWED_USERS` to `bridge/.env` (`make .env` creates the
tokens; `make env-update` adds any missing ones), and `LLM_*`. No per-project environment is
needed; channels are bound in Discord. From `bridge/`:

```sh
make devdep         # spool and weftline containers (ports 8787 and 8788)
make plugin-discord # on the host: merged plugin, MCP on 0.0.0.0:8790, state in .omh-dev/discord
```

`make plugin-discord` exports `SPOOL_ROOT` (default `omh`), `SPOOL_URL`, `WEFTLINE_URL`,
`SCRIBE_HOST=0.0.0.0` and `DISCORD_STATE_DIR=.omh-dev/discord`. `dev/weftline/weftline.yaml` is
the image's config with `tools.scribe.url` pointed at
`http://host.docker.internal:${SCRIBE_PORT:-8790}/mcp` and `token: ${SCRIBE_TOKEN}`;
`plugins.discord` uses `token: ${DISCORD_PLUGIN_TOKEN}` and `allow: [trigger, subscribe]`;
`agents.discord` binds the five scribe tools to `session_id` and `project`. `dev/spool.yaml`
gives the weftline token read and write on the whole `omh/` root and the bridge token read and
write on `omh/` (so it can write back `{root}/*/project.md`), and the lead token read on `omh/`.

After the plugin is running and `omh-bridge` is watching the same spool root, bind a channel in
Discord with `/settings project:<name>`; `<name>` must be a git repository directly under
`projects_root` in the bridge's `bridge.yaml`. `make check` validates the dev weftline config in
its image.

## Tests

```sh
make plugin-test
```

- `uv run weftline/tests/test_scribe_ops.py` — `scribe_ops`, `bindings`, `mcp_server` and
  `config` against a real local spool server (`../../spool`, built): validation, requests,
  submissions, drafts, `plan_submit`, `run_revise`, `run_approve`, `run_cancel`,
  `project_register`, MCP auth and error paths.
- The pytest suite in `tests/discord/` (rosetta's chat tests plus v2 `test_omh.py`, `test_runs.py`
  and `test_render.py`): bindings, `/settings`, `/plan`, cards, buttons, side runs, spool watch
  backfill and retries, weftline client, with Discord and weftline mocked.

Both need `../../spool` and `../../weftline` beside oh-my-herdr. `make image-test` smoke-tests the
image further (`docker/test-image.sh`).
