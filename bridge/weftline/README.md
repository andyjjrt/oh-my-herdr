# weftline plugins

`uv` scripts that connect weftline to the omh spool over the [directory protocol](../PROTOCOL.md); see [the bridge README](../README.md) for the bridge.

## Plugins

- `scribe.py` — MCP tool server, configured as `tools.scribe` (`/mcp`, default `127.0.0.1:8790`). It files requests, feedback, and intents in spool with `request_add`, `request_list`, `batch_open`, `batch_status`, `run_revise`, `run_approve`, and `batch_cancel`. Every tool takes `session_id` and `project`, both meant to be bound (`session_id: core.session_id`, `project: discord.project`) so the model supplies neither; `project` picks the spool prefix among `SCRIBE_PROJECTS`, and with one project it may be left out. scribe writes `requester_session` into the request or intent.
- `discord_bot.py` (code in `omh_discord/`) — the Discord front end, configured as `plugins.discord` (`allow: [trigger, subscribe, "hook:run.before"]`) with its own agent, `agents.discord`. Mentions of the bot and replies to it, from listed members in a channel of `DISCORD_PROJECTS`, become runs in session `discord/<guild>:<channel>:<user>` with the channel's project in their context, streamed into one Discord message. For each project it watches spool with trigger.py's code (`SpoolTrigger`), for its own sessions only: drafts and run states become run cards (`cards.py`, Components V2) with Approve / Request changes / Cancel buttons, and every report is also given to the model as `background` named `omh` on the member's next turn. The buttons and the "Plan these requests" button call scribe over MCP (`scribe_client.py`); the agent has no approve or cancel tool. Its chat core (`runs.py`, `pending.py`, `render.py`, `events.py`, and trimmed `answers.py`, `steps.py`, `message.py`) is ported from andyjjrt/rosetta's `rosetta/chat/`; keep those files close to rosetta's so fixes carry over. Every tool of `agents.discord` needs a label in `steps.py`.
- `trigger.py` — weftline `run.before` mutate hook plugin for a front end of your own, configured as `plugins.trigger` (`allow: ["hook:run.before"]`); the image does not run it. It long-polls spool events under `{OMH_PREFIX}/batches/` and queues reports per requester session (read from the batch's earliest triage intent). Weftline sessions belong to the plugin that created them, so the trigger cannot start a run in the requester's session; it injects queued reports as `background` named `omh` on that session's next turn instead. Sessions whose ID starts with one of `TRIGGER_SKIP_SESSION_PREFIXES` are skipped.

## Environment

| Variable | Plugin | Default | Description |
| --- | --- | --- | --- |
| `SPOOL_WEFTLINE_TOKEN` | all | required | Spool bearer token with read on `<project>/` and write on `<project>/requests/` and `<project>/batches/`, for every project |
| `SPOOL_URL` | all | `http://127.0.0.1:8787` | Spool base URL |
| `SCRIBE_PROJECTS` | scribe | `OMH_PREFIX` | Comma-separated project codes (each also its spool prefix) that scribe writes to; the image sets it from `DISCORD_PROJECTS` |
| `OMH_PREFIX` | scribe, trigger | `omh` | The one project when `SCRIBE_PROJECTS` is not set; trigger's spool prefix |
| `SCRIBE_HOST` | scribe | `127.0.0.1` | Listen host (`0.0.0.0` in `make plugin-scribe` so the container can reach it) |
| `SCRIBE_PORT` | scribe | `8790` | Listen port |
| `SCRIBE_TOKEN` | scribe, discord | none | Bearer token required on `/mcp` when set; must match `tools.scribe.token`. Required when `SCRIBE_HOST` is not a loopback address |
| `SCRIBE_URL` | discord | `http://127.0.0.1:8790/mcp` | Where the bot calls scribe for its buttons |
| `WEFTLINE_URL` | trigger, discord | `ws://127.0.0.1:8787/plugin/v1` | Weftline core WebSocket endpoint |
| `DISCORD_BOT_TOKEN` | discord | required | The Discord bot's token (Message Content intent on) |
| `DISCORD_ALLOWED_USERS` | discord | required | Comma-separated member IDs that may use the bot and press its buttons |
| `DISCORD_PROJECTS` | discord | required | `<project>=<channel id>,...;<project>=...`: each channel (and its threads) belongs to one project |
| `DISCORD_PLUGIN_TOKEN` | discord | required | Must match `plugins.discord.token` |
| `DISCORD_PLUGIN` / `DISCORD_AGENT` | discord | `discord` / `discord` | The plugin and agent names in weftline.yaml |
| `DISCORD_STATE_DIR` | discord | `./.omh-discord` | Answers in progress (`pending-runs.json`), cards and button keys (`cards.json`), each project's spool cursor (`spool-<project>.json`) |
| `TRIGGER_PLUGIN_TOKEN` | trigger | required | Must match `plugins.trigger.token` |
| `TRIGGER_STATE` | trigger | `./.trigger-state.json` | Persisted cursor, reporting state, and queued reports |
| `TRIGGER_SKIP_SESSION_PREFIXES` | trigger | none | Comma-separated session ID prefixes to skip |

## Dev flow

With `.env` created by `make .env` (or `make env-update` adding the new generated tokens to an existing one) and `DISCORD_BOT_TOKEN`, `DISCORD_ALLOWED_USERS` and `DISCORD_PROJECTS` added to it, from the repo root:

```sh
make env-update
make devdep         # spool and weftline containers
make plugin-scribe  # terminal 1: scribe on 0.0.0.0:8790, for DISCORD_PROJECTS' projects
make plugin-discord # terminal 2: the Discord bot, state in .omh-dev/discord
```

`dev/weftline/weftline.yaml` is the image's config with the scribe tool server on the host: `tools.scribe` points at `http://host.docker.internal:${SCRIBE_PORT:-8790}/mcp` with `token: ${SCRIBE_TOKEN}`, `plugins.discord` uses `token: ${DISCORD_PLUGIN_TOKEN}`, and `agents.discord` allows five scribe tools (`replay: safe` for `request_list` and `batch_status`, `unsafe` for the rest), each binding `session_id` and `project`, with the discord hook at `run.before`. The dev spool config (`dev/spool.yaml`) gives the weftline token the `omh/` prefix only: add your other projects there.

## Tests

```sh
make plugin-test
```

Runs `uv run weftline/tests/test_scribe.py` and `uv run weftline/tests/test_trigger.py` (both need `../../spool`, beside oh-my-herdr, built), then the Discord front end's pytest suite in `tests/discord/` (rosetta's chat tests for the ported modules, plus `test_omh.py` for the settings and project map, sessions, run cards, buttons, reports and the agent's binds). `make image-test` runs the bot's weftline client against real core in the image and builds a run card with the image's discord.py.
