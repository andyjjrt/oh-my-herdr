#!/usr/bin/env bash
# Smoke test of the omh-weftline image against a real spool container:
#   docker/test-image.sh [image]        (default omh-weftline:dev; run from bridge/)
#
# Checks: `--check` accepts the bundled config; bad Discord settings stop the container before
# anything starts; without a bot token the container starts scribe and core and weftline answers
# /healthz; scribe files a request under the spool root (`omh/demo/requests/`) through MCP; the
# Discord plugin's run client (omh_discord.runs) starts a run of the `discord` agent and its run.before hook is
# called; the bot's run cards build with the image's discord.py; everything is still running a few
# seconds later; `docker stop` exits cleanly. The model endpoint is a dummy, so that run fails, and
# no Discord connection is made.
set -euo pipefail

IMAGE="${1:-omh-weftline:dev}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE="$(dirname "$HERE")"
SPOOL_TAG="$(sed -n 's/^spool-client = .*tag = "v\([^"]*\)".*/\1/p' "$BRIDGE/Cargo.toml")"
SPOOL_IMAGE="${SPOOL_IMAGE:-ghcr.io/lumewarp/spool:${SPOOL_TAG}}"
ID="omhwt-$$"
NET="$ID-net"
tok() { openssl rand -hex 24; }
ADMIN="$(tok)"; WEFT="$(tok)"; SCRIBE="$(tok)"; DPLUG="$(tok)"

cleanup() {
  docker rm -f "$ID-spool" "$ID-weft" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; docker logs "$ID-weft" 2>&1 | tail -40 >&2 || true; exit 1; }
step() { echo "--- $*"; }

ENV_ARGS=(-e LLM_BASE_URL=http://127.0.0.1:9/v1 -e LLM_API_KEY=dummy -e LLM_DEFAULT_MODEL=dummy
          -e SCRIBE_TOKEN="$SCRIBE" -e DISCORD_PLUGIN_TOKEN="$DPLUG"
          -e SPOOL_URL="http://$ID-spool:8787" -e SPOOL_WEFTLINE_TOKEN="$WEFT"
          -e SCRIBE_PROJECTS=demo)

step "config check"
docker run --rm "${ENV_ARGS[@]}" "$IMAGE" --check --config /etc/weftline/weftline.yaml \
  || fail "weftline --check rejected the bundled config"

step "Discord settings are checked before anything starts"
OUT="$(docker run --rm "${ENV_ARGS[@]}" -e DISCORD_BOT_TOKEN=dummy "$IMAGE" 2>&1)" && fail "started without an allowlist"
grep -q "DISCORD_ALLOWED_USERS is required" <<<"$OUT" || { echo "$OUT" >&2; fail "no allowlist error"; }
OUT="$(docker run --rm "${ENV_ARGS[@]}" -e DISCORD_BOT_TOKEN=dummy -e DISCORD_ALLOWED_USERS=1 \
  -e DISCORD_PROJECTS='demo=2;rosetta=2' "$IMAGE" 2>&1)" && fail "started with a channel in two projects"
grep -q "channel 2 is in both 'demo' and 'rosetta'" <<<"$OUT" || { echo "$OUT" >&2; fail "no project map error"; }

step "headless mode requires SCRIBE_PROJECTS"
OUT="$(docker run --rm "${ENV_ARGS[@]}" -e SCRIBE_PROJECTS= "$IMAGE" 2>&1)" && fail "started without SCRIBE_PROJECTS"
grep -q "SCRIBE_PROJECTS is required" <<<"$OUT" || { echo "$OUT" >&2; fail "no SCRIBE_PROJECTS error"; }

step "spool ($SPOOL_IMAGE)"
docker network create "$NET" >/dev/null
docker run -d --name "$ID-spool" --network "$NET" \
  -e SPOOL_ADMIN_TOKEN="$ADMIN" -e SPOOL_WEFTLINE_TOKEN="$WEFT" \
  -e SPOOL_BRIDGE_TOKEN="$(tok)" -e SPOOL_LEAD_TOKEN="$(tok)" \
  -v "$BRIDGE/dev/spool.yaml:/etc/spool/spool.yaml:ro" "$SPOOL_IMAGE" >/dev/null

step "omh-weftline ($IMAGE)"
docker run -d --name "$ID-weft" --network "$NET" -p 127.0.0.1::8787 "${ENV_ARGS[@]}" "$IMAGE" >/dev/null
PORT="$(docker port "$ID-weft" 8787/tcp | head -1 | sed 's/.*://')"
for _ in $(seq 150); do
  docker logs "$ID-weft" 2>&1 | grep -q 'omh-weftline: ready' && break
  [ "$(docker inspect -f '{{.State.Running}}' "$ID-weft")" = true ] || fail "container exited during startup"
  sleep 0.2
done
docker logs "$ID-weft" 2>&1 | grep -q 'omh-weftline: ready (projects: demo)' || fail "not ready in 30 s"
curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null || fail "/healthz not reachable from the host"

step "scribe files a request in spool"
docker exec -i -e SCRIBE_TOKEN="$SCRIBE" "$ID-weft" python - <<'PY' || fail "scribe request_add failed"
import asyncio, os
import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

async def main():
    headers = {"Authorization": f"Bearer {os.environ['SCRIBE_TOKEN']}"}
    async with httpx.AsyncClient(headers=headers) as http:
        async with streamable_http_client("http://127.0.0.1:8790/mcp", http_client=http) as (r, w, _):
            async with ClientSession(r, w) as s:
                await s.initialize()
                res = await s.call_tool("request_add", {"title": "smoke", "body": "from test-image.sh",
                                                        "session_id": "smoke-session", "id": "smoke",
                                                        "project": "demo"})
                assert not res.isError, res.content
asyncio.run(main())
PY
docker exec "$ID-weft" python -c "
import urllib.request
req = urllib.request.Request('http://$ID-spool:8787/o?prefix=omh/demo/requests/', headers={'Authorization': 'Bearer $ADMIN'})
body = urllib.request.urlopen(req, timeout=5).read().decode()
assert 'smoke' in body, body
" || fail "request not found in spool"

step "discord plugin: a run of the discord agent, with its run.before hook"
docker exec -i "$ID-weft" python - <<'PY' || fail "discord plugin run failed"
import asyncio, os, tempfile
from pathlib import Path
from omh_discord.events import Completed, Failed
from omh_discord.pending import PendingStore
from omh_discord.runs import RunRequest, WeftlineRuns

async def main():
    seen = []
    async def background(ctx):
        seen.append(dict(ctx))
        return {"omh": "Batch b1 run r1: running"}
    async def recovered(record, handle):
        pass
    runs = WeftlineRuns(
        "ws://127.0.0.1:8787/plugin/v1", os.environ["DISCORD_PLUGIN_TOKEN"], "discord",
        PendingStore(Path(tempfile.mkdtemp()) / "pending.json"),
        on_recovered=recovered, on_fatal=lambda exc: print("fatal:", exc), background=background,
    )
    await runs.start()
    try:
        ctx = {"user_id": "3", "guild_id": "1", "channel_id": "2", "message_id": "1", "project": "demo"}
        handle = await runs.run(RunRequest(message_id=1, channel_id=2, session="1:2:3",
                                           text="hello", context=ctx, metadata={}))
        events = [e async for e in handle]
        await handle.finish()
        assert isinstance(events[-1], (Failed, Completed)), events
        assert seen and seen[0].get("user_id") == "3", seen
    finally:
        await runs.aclose()

asyncio.run(asyncio.wait_for(main(), 120))
PY

step "run cards build with the image's discord.py"
docker exec -i "$ID-weft" python - <<'PY' || fail "run cards failed"
import tempfile
from pathlib import Path
import discord
from omh_discord import cards as C
from omh_discord.message import SessionAddress
from omh_discord.reports import apply_document

store = C.CardStore(Path(tempfile.mkdtemp()) / "cards.json")
draft = "---\nrun: r1\ndigest: 0123abcd\ncovers: [smoke]\n---\n# Smoke\n\ncovers: smoke\n"
assert apply_document(store, "demo", SessionAddress(1, 2, 3), "draft", "b1", "r1", draft)
view = C.card_view(store.cards["demo/b1/r1"])
payload = view.to_components()
labels = [i.label for i in view.walk_children() if isinstance(i, discord.ui.Button)]
assert labels == ["Approve", "Request changes", "Cancel"], labels
assert view.has_components_v2() and payload, payload
store.save()
PY

step "still running after 5 s"
sleep 5
[ "$(docker inspect -f '{{.State.Running}}' "$ID-weft")" = true ] || fail "container exited"
# Our processes' own error lines (weftline logs the dummy model's failed run, which is expected).
if docker logs "$ID-weft" 2>&1 | grep -E '^omh-weftline: .*exited with code|^scribe: .*(required|invalid)|^discord: (ERROR|CRITICAL)'; then
  fail "a process reported an error"
fi

step "docker stop"
docker stop -t 20 "$ID-weft" >/dev/null
CODE="$(docker inspect -f '{{.State.ExitCode}}' "$ID-weft")"
[ "$CODE" = 0 ] || fail "exit code $CODE after docker stop"

echo "ok: $IMAGE"
