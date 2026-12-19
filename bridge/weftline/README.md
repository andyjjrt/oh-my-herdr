# weftline plugins

Single-file `uv` scripts that connect weftline to the omh spool over the [directory protocol](../PROTOCOL.md); see [the bridge README](../README.md) for the bridge.

## Plugins

- `scribe.py` — MCP tool server for the assistant, configured as `tools.scribe` (`/mcp`, default `127.0.0.1:8790`). It files requests, feedback, and intents in spool with `request_add`, `request_list`, `batch_open`, `batch_status`, `run_revise`, `run_approve`, and `batch_cancel`. Every tool binds `session_id: core.session_id`, so the model never supplies it, and `scribe.py` writes `requester_session` into the request or intent.
- `trigger.py` — weftline `run.before` mutate hook plugin, configured as `plugins.trigger` (`allow: ["hook:run.before"]`). It long-polls spool events under `{OMH_PREFIX}/batches/` and queues reports per requester session (read from the batch's earliest triage intent). Weftline sessions belong to the plugin that created them, so the trigger cannot start a run in the requester's session; it injects queued reports as `background` named `omh` on that session's next turn instead.

## Environment

| Variable | Plugin | Default | Description |
| --- | --- | --- | --- |
| `SPOOL_WEFTLINE_TOKEN` | both | required | Spool bearer token with read on `omh/` and write on `omh/requests/` and `omh/batches/` |
| `OMH_PREFIX` | both | `omh` | Spool key prefix |
| `SPOOL_URL` | both | `http://127.0.0.1:8787` | Spool base URL |
| `SCRIBE_HOST` | scribe | `127.0.0.1` | Listen host (`0.0.0.0` in `make plugin-scribe` so the container can reach it) |
| `SCRIBE_PORT` | scribe | `8790` | Listen port |
| `SCRIBE_TOKEN` | scribe | none | Bearer token required on `/mcp` when set; must match `tools.scribe.token`. Required when `SCRIBE_HOST` is not a loopback address |
| `TRIGGER_PLUGIN_TOKEN` | trigger | required | Must match `plugins.trigger.token` |
| `WEFTLINE_URL` | trigger | `ws://127.0.0.1:8787/plugin/v1` | Weftline core WebSocket endpoint |
| `TRIGGER_STATE` | trigger | `./.trigger-state.json` | Persisted cursor, reporting state, and queued reports |

## Dev flow

With `.env` created by `make .env` (or `make env-update` adding the new generated tokens to an existing one), from the repo root:

```sh
make env-update
make devdep         # spool and weftline containers
make plugin-scribe  # terminal 1: scribe on 0.0.0.0:8790
make plugin-trigger # terminal 2: trigger, state in .omh-dev/trigger-state.json
make chat           # terminal 3: ../../weftline/plugins/cli/cli_chat.py
```

`dev/weftline/weftline.yaml` wires both plugins: `tools.scribe` points at `http://host.docker.internal:${SCRIBE_PORT:-8790}/mcp` with `token: ${SCRIBE_TOKEN}`, `plugins.trigger` uses `token: ${TRIGGER_PLUGIN_TOKEN}`, and `agents.assistant` allows the seven scribe tools (`replay: safe` for `request_list` and `batch_status`, `unsafe` for the rest) with the trigger hook at `run.before`.

## Tests

```sh
make plugin-test
```

Runs `uv run weftline/tests/test_scribe.py` and `uv run weftline/tests/test_trigger.py`; both need `../../spool` (beside oh-my-herdr) built.
