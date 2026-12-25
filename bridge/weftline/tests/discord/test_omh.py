"""Tests for the merged Bridge v2 Discord front end (`bot.py`, `cards.py`, `side_runs.py`, `spool_watch.py`)."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import discord
import httpx
import pytest
from test_runs import AGENT, TOKEN, FakeWeftlineServer, _RpcError

from omh_discord import cards as C
from omh_discord import steps as S
from omh_discord.bindings import Bindings
from omh_discord.bot import NOT_ALLOWED_REPLY, STALE_REPLY, OmhBot
from omh_discord.config import load_settings
from omh_discord.scribe_ops import SpoolClient, format_frontmatter
from omh_discord.side_runs import SideRunQueue, run_sync_loop
from omh_discord.spool_watch import SpoolReadError, SpoolWatcher

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


BASE_ENV: dict[str, str] = {
    "DISCORD_BOT_TOKEN": "bot-token",
    "DISCORD_ALLOWED_USERS": "11,12",
    "DISCORD_PLUGIN_TOKEN": TOKEN,
    "SPOOL_WEFTLINE_TOKEN": "spool-token",
    "SPOOL_ROOT": "omh",
}


# ---------------------------------------------------------------------------
# In-memory fake Spool HTTP transport for fast, network-free tests
# ---------------------------------------------------------------------------


class FakeSpoolStore:
    """Minimal in-memory spool server supporting /o, /o/{key}, and /events."""

    def __init__(self) -> None:
        self.objects: dict[str, tuple[str, str]] = {}  # key -> (content, etag)
        self.events: list[dict[str, Any]] = []
        self._seq = 0
        self.fail_get: dict[str, int] = {}  # key -> number of GETs to answer with 503

    def put(self, key: str, content: str) -> str:
        self._seq += 1
        etag = f'"e{self._seq}"'
        self.objects[key] = (content, etag)
        self.events.append({"seq": self._seq, "key": key, "op": "put"})
        return etag

    def make_client(self, root: str = "omh") -> SpoolClient:
        store = self

        def handler(request: httpx.Request) -> httpx.Response:
            path = request.url.path
            if path == "/events":
                prefix = request.url.params.get("prefix", "")
                since_raw = request.url.params.get("since")
                since = int(since_raw) if since_raw is not None else None
                if since is None:
                    return httpx.Response(200, json={"events": [], "cursor": store._seq})
                evs = [
                    e
                    for e in store.events
                    if e["seq"] > since and e["key"].startswith(prefix)
                ]
                return httpx.Response(200, json={"events": evs, "cursor": store._seq})

            if path == "/o":
                prefix = request.url.params.get("prefix", "")
                items = [
                    {"key": k, "etag": etag}
                    for k, (_, etag) in sorted(store.objects.items())
                    if k.startswith(prefix)
                ]
                return httpx.Response(200, json=items)

            if path.startswith("/o/"):
                key = path[len("/o/") :]
                if request.method == "HEAD":
                    if key not in store.objects:
                        return httpx.Response(404)
                    return httpx.Response(200, headers={"ETag": store.objects[key][1]})
                if request.method == "GET":
                    if store.fail_get.get(key, 0) > 0:
                        store.fail_get[key] -= 1
                        return httpx.Response(503, text="unavailable")
                    if key not in store.objects:
                        return httpx.Response(404)
                    content, etag = store.objects[key]
                    return httpx.Response(200, text=content, headers={"ETag": etag})
                if request.method == "PUT":
                    inm = request.headers.get("if-none-match")
                    im = request.headers.get("if-match")
                    if inm == "*" and key in store.objects:
                        return httpx.Response(412, text="exists")
                    if im is not None and (
                        key not in store.objects or store.objects[key][1] != im
                    ):
                        return httpx.Response(412, text="etag mismatch")
                    etag = store.put(key, request.content.decode("utf-8"))
                    return httpx.Response(201, headers={"ETag": etag})
            return httpx.Response(404)

        http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        return SpoolClient("http://fake-spool", "spool-token", root, http_client=http)


class RecordingChannel:
    def __init__(self, channel_id: int = 21, guild_id: int = 1) -> None:
        self.id = channel_id
        self.guild = SimpleNamespace(id=guild_id, name="TestGuild")
        self.sent: list[dict[str, Any]] = []
        self.edits: list[tuple[int, dict[str, Any]]] = []
        self._next_id = 1000
        self.fail_send = False

    async def send(self, content: str | None = None, **kwargs: Any) -> Any:
        if self.fail_send:
            raise _discord_not_found()
        self._next_id += 1
        mid = self._next_id
        self.sent.append({"id": mid, "content": content, **kwargs})
        return SimpleNamespace(id=mid)

    def get_partial_message(self, message_id: int) -> Any:
        ch = self

        class _Partial:
            async def edit(self, **kwargs: Any) -> None:
                ch.edits.append((message_id, kwargs))

        return _Partial()

    async def typing(self) -> None:
        return None


def _discord_not_found() -> discord.NotFound:
    resp = SimpleNamespace(status=404, reason="Not Found")
    return discord.NotFound(resp, "Unknown Interaction")  # type: ignore[arg-type]


class FakeResponse:
    def __init__(self, *, fail_defer: bool = False, fail_edit: bool = False) -> None:
        self.fail_defer = fail_defer
        self.fail_edit = fail_edit
        self.deferred = False
        self.messages: list[dict[str, Any]] = []
        self.edits: list[dict[str, Any]] = []

    async def defer(self, **kwargs: Any) -> None:
        if self.fail_defer:
            raise _discord_not_found()
        self.deferred = True

    async def send_message(self, content: str, **kwargs: Any) -> None:
        self.messages.append({"content": content, **kwargs})

    async def edit_message(self, **kwargs: Any) -> None:
        if self.fail_edit:
            raise _discord_not_found()
        self.edits.append(kwargs)


class FakeFollowup:
    def __init__(self) -> None:
        self.messages: list[dict[str, Any]] = []

    async def send(self, content: str, **kwargs: Any) -> None:
        self.messages.append({"content": content, **kwargs})


def _make_interaction(
    *,
    channel: Any,
    user_id: int = 11,
    guild_id: int | None = 1,
    custom_id: str | None = None,
    fail_defer: bool = False,
    fail_edit: bool = False,
) -> Any:
    resp = FakeResponse(fail_defer=fail_defer, fail_edit=fail_edit)
    followup = FakeFollowup()
    original_edits: list[dict[str, Any]] = []
    deleted = False

    async def edit_original_response(**kwargs: Any) -> None:
        original_edits.append(kwargs)

    async def delete_original_response() -> None:
        nonlocal deleted
        deleted = True

    return SimpleNamespace(
        id=5555,
        type=(
            discord.InteractionType.component
            if custom_id is not None
            else discord.InteractionType.application_command
        ),
        data={"custom_id": custom_id} if custom_id is not None else {},
        channel=channel,
        guild_id=guild_id,
        user=SimpleNamespace(id=user_id),
        response=resp,
        followup=followup,
        edit_original_response=edit_original_response,
        delete_original_response=delete_original_response,
        original_edits=original_edits,
    )


def _draft_md(
    run: str,
    digest: str,
    *,
    covers: list[str] | None = None,
    submission: str | None = None,
    title: str = "Plan title",
) -> str:
    fm = format_frontmatter(
        [
            ("run", run),
            ("digest", digest),
            ("covers", covers or ["req-1"]),
            ("submission", submission),
            ("updated_at", "2026-12-20T15:00:00Z"),
        ]
    )
    return f"{fm}# {title}\n\nPlan details.\n"


def _make_bot(
    tmp_path: Path,
    spool_store: FakeSpoolStore,
    weftline_url: str,
    channels: dict[int, RecordingChannel],
) -> OmhBot:
    settings = load_settings(
        {
            **BASE_ENV,
            "WEFTLINE_URL": weftline_url,
            "DISCORD_STATE_DIR": str(tmp_path),
        }
    )
    spool = spool_store.make_client(settings.spool_root)
    bindings = Bindings.in_dir(settings.state_dir)
    bot = OmhBot(
        settings,
        spool=spool,
        bindings=bindings,
        edit_interval=0.02,
        typing_interval=60.0,
    )
    bot.get_channel = lambda cid: channels.get(cid)  # type: ignore[method-assign]
    return bot


def _view_buttons(view: discord.ui.LayoutView) -> list[discord.ui.Button[Any]]:
    return [item for item in view.walk_children() if isinstance(item, discord.ui.Button)]


def _view_texts(view: discord.ui.LayoutView) -> list[str]:
    return [
        item.content
        for item in view.walk_children()
        if isinstance(item, discord.ui.TextDisplay)
    ]


# ---------------------------------------------------------------------------
# B2: Unique ULID request_ids (no same-ms collision) + conflict is terminal
# ---------------------------------------------------------------------------


def test_b2_same_ms_summaries_get_distinct_ulid_request_ids(tmp_path: Path) -> None:
    store = FakeSpoolStore()
    bindings = Bindings.in_dir(tmp_path)
    bindings.bind(21, "proj", 11, state="ok")
    cards = C.CardStore(tmp_path / "cards.json")
    side_runs = SideRunQueue.in_dir(tmp_path)
    watcher = SpoolWatcher(store.make_client(), bindings, cards, side_runs, tmp_path)

    for i in range(10):
        watcher.apply_draft_doc("proj", f"r{i}", _draft_md(f"r{i}", f"a{i:07x}"))

    req_ids = [it.request_id for it in side_runs.items]
    assert len(req_ids) == 10
    assert len(set(req_ids)) == 10
    assert all(rid.startswith("side-") for rid in req_ids)


async def test_b2_conflict_is_terminal_and_dropped(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    ch = RecordingChannel(21)
    conflict_calls = 0

    async with FakeWeftlineServer() as server:
        async def always_conflict(_ws: Any, _req_id: Any, _params: dict[str, Any]) -> Any:
            nonlocal conflict_calls
            conflict_calls += 1
            raise _RpcError("conflict", "fingerprint mismatch")

        server.on_run_start = always_conflict
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch})
        bot.bindings.bind(21, "proj", 11, state="ok")
        await bot.runs.start()
        try:
            await server.wait_for_subscription(1)
            bot.side_runs.enqueue(
                kind="triage_failed",
                project="proj",
                guild_id=1,
                channel_id=21,
                user_id=11,
                prompt="Triage failed.",
            )
            await bot.sync_once()
            await bot.sync_once()
            assert conflict_calls == 1
            assert bot.side_runs.items == []
        finally:
            await bot.close()


# ---------------------------------------------------------------------------
# B3: Accepted-but-reply-lost then retry attaches and renders output
# ---------------------------------------------------------------------------


async def test_b3_ambiguous_unavailable_then_retry_renders_output(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    ch = RecordingChannel(21)
    dropped = 0

    async with FakeWeftlineServer() as server:
        async def drop_first_two(ws: Any, _req_id: Any, params: dict[str, Any]) -> Any:
            nonlocal dropped
            dropped += 1
            if dropped <= 2:
                server.default_start_run(params)
                await ws.close()
                return None
            return server.default_start_run(params)

        server.on_run_start = drop_first_two
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch})
        bot.side_runs._base_backoff = 0.0
        bot.bindings.bind(21, "proj", 11, state="ok")
        await bot.runs.start()
        try:
            await server.wait_for_subscription(1)
            bot.watcher.apply_draft_doc("proj", "r1", _draft_md("r1", "aaaaaaaa"))

            # Pass 1: card posted; summary run.start accepted by core, reply lost -> Unavailable.
            await bot.sync_once()
            assert len(ch.sent) == 1  # card posted
            assert len(server.runs) == 1
            assert len(bot.side_runs.items) == 1
            assert bot.side_runs.items[0].attempted is True

            # Complete the run on server while bot reconnects.
            run_id = next(iter(server.runs))
            server.set_run_state(run_id, "completed", text="Summary of r1.")

            # Pass 2: retry passes retried=True -> attaches on duplicate and renders output!
            await bot.sync_once()
            assert bot.side_runs.items == []
            await asyncio.sleep(0.15)
            assert any(m.get("content") == "Summary of r1." for m in ch.sent)
        finally:
            await bot.close()


# ---------------------------------------------------------------------------
# B1: Summary waits until card is posted instead of being dropped
# ---------------------------------------------------------------------------


async def test_b1_summary_waits_for_card_message_id(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    ch = RecordingChannel(21)
    ch.fail_send = True

    async with FakeWeftlineServer() as server:
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch})
        bot.bindings.bind(21, "proj", 11, state="ok")
        await bot.runs.start()
        try:
            await server.wait_for_subscription(1)
            bot.watcher.apply_draft_doc("proj", "r1", _draft_md("r1", "aaaaaaaa"))

            # Card send fails -> card.message_id is still None -> summary MUST wait, not drop.
            await bot.sync_once()
            assert bot.cards.cards["proj/r1"].message_id is None
            assert len(bot.side_runs.items) == 1
            assert len(server.start_params) == 0

            # Now channel accepts sends -> card posts and summary starts!
            ch.fail_send = False
            await bot.sync_once()
            assert bot.cards.cards["proj/r1"].message_id is not None
            assert bot.side_runs.items == []
            assert len(server.start_params) == 1
        finally:
            await bot.close()


# ---------------------------------------------------------------------------
# B7: First start / lost cursor backfill
# ---------------------------------------------------------------------------


async def test_b7_backfill_loads_unapproved_drafts_and_skips_approved(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    spool_store.put(
        "omh/proj/project.md",
        format_frontmatter([("name", "proj"), ("state", "ok"), ("repo", "/repos/proj")]),
    )
    spool_store.put(
        "omh/proj/status.md",
        "---\nruns:\n  r-done:\n    state: approved\n  r-draft:\n    state: draft\n---\n",
    )
    spool_store.put("omh/proj/drafts/r-done.md", _draft_md("r-done", "11111111"))
    spool_store.put("omh/proj/drafts/r-draft.md", _draft_md("r-draft", "22222222"))

    bindings = Bindings.in_dir(tmp_path)
    bindings.bind(21, "proj", 11, state="pending")
    cards = C.CardStore(tmp_path / "cards.json")
    side_runs = SideRunQueue.in_dir(tmp_path)
    watcher = SpoolWatcher(spool_store.make_client(), bindings, cards, side_runs, tmp_path)

    assert watcher.cursor is None
    await watcher.poll_once()

    assert watcher.cursor is not None
    assert bindings.is_ok("proj")
    assert "proj/r-draft" in cards.cards
    assert "proj/r-done" not in cards.cards
    assert any(it.kind == "draft_summary" and it.card_id == "proj/r-draft" for it in side_runs.items)


async def test_b7_backfill_retries_when_status_read_fails(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    spool_store.put(
        "omh/proj/project.md",
        format_frontmatter([("name", "proj"), ("state", "ok"), ("repo", "/repos/proj")]),
    )
    spool_store.put("omh/proj/status.md", "---\nruns:\n  r-done:\n    state: approved\n---\n")
    spool_store.put("omh/proj/drafts/r-done.md", _draft_md("r-done", "11111111"))
    spool_store.fail_get["omh/proj/status.md"] = 1

    bindings = Bindings.in_dir(tmp_path)
    bindings.bind(21, "proj", 11, state="pending")
    cards = C.CardStore(tmp_path / "cards.json")
    side_runs = SideRunQueue.in_dir(tmp_path)
    watcher = SpoolWatcher(spool_store.make_client(), bindings, cards, side_runs, tmp_path)

    with pytest.raises(SpoolReadError):
        await watcher.poll_once()
    assert watcher.cursor is None
    assert "proj/r-done" not in cards.cards

    await watcher.poll_once()
    assert watcher.cursor is not None
    assert "proj/r-done" not in cards.cards


async def test_transient_read_error_keeps_cursor_and_event_is_retried(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    bindings = Bindings.in_dir(tmp_path)
    bindings.bind(21, "proj", 11, state="pending")
    cards = C.CardStore(tmp_path / "cards.json")
    side_runs = SideRunQueue.in_dir(tmp_path)
    watcher = SpoolWatcher(spool_store.make_client(), bindings, cards, side_runs, tmp_path)
    await watcher.poll_once()  # backfill: nothing yet
    start = watcher.cursor

    spool_store.put(
        "omh/proj/project.md",
        format_frontmatter([("name", "proj"), ("state", "ok"), ("repo", "/repos/proj")]),
    )
    spool_store.fail_get["omh/proj/project.md"] = 1
    with pytest.raises(SpoolReadError):
        await watcher.poll_once()
    assert watcher.cursor == start
    assert not bindings.is_ok("proj")

    await watcher.poll_once()
    assert bindings.is_ok("proj")


# ---------------------------------------------------------------------------
# B9 & B10: Sync loop survives exceptions; failing item doesn't block others
# ---------------------------------------------------------------------------


async def test_b9_sync_loop_survives_unexpected_exception() -> None:
    calls = 0
    done = asyncio.Event()

    async def flaky_step() -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("boom")
        done.set()

    wake = asyncio.Event()
    task = asyncio.create_task(
        run_sync_loop(flaky_step, wake, idle_interval=0.05, base_backoff=0.01, max_backoff=0.05)
    )
    try:
        await asyncio.wait_for(done.wait(), timeout=1.0)
        assert calls >= 2
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


async def test_b10_failing_item_backoff_does_not_block_other_items(tmp_path: Path) -> None:
    now = [100.0]
    queue = SideRunQueue.in_dir(
        tmp_path, base_backoff=30.0, max_backoff=60.0, clock=lambda: now[0]
    )
    first = queue.enqueue(
        kind="triage_failed", project="p1", guild_id=1, channel_id=21, user_id=11, prompt="fail"
    )
    second = queue.enqueue(
        kind="triage_failed", project="p2", guild_id=1, channel_id=22, user_id=11, prompt="ok"
    )
    started_ids: list[str] = []

    async def starter(item: Any, _retried: bool) -> Any:
        if item.id == first.id:
            return "retry"
        started_ids.append(item.id)
        return "started"

    count = await queue.process_due(starter)
    assert count == 1
    assert started_ids == [second.id]
    assert [it.id for it in queue.items] == [first.id]
    assert queue.items[0].next_retry_at > now[0]


# ---------------------------------------------------------------------------
# C1, C2, C3, S16: Buttons (Approve, Request changes, Cancel + Confirm)
# ---------------------------------------------------------------------------


async def test_c1_defer_and_edit_raising_leave_card_unchanged(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    ch = RecordingChannel(21)

    async with FakeWeftlineServer() as server:
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch})
        bot.bindings.bind(21, "proj", 11, state="ok")
        draft_text = _draft_md("r1", "aaaaaaaa")
        spool_store.put("omh/proj/drafts/r1.md", draft_text)
        bot.watcher.apply_draft_doc("proj", "r1", draft_text)
        card = bot.cards.cards["proj/r1"]
        card.message_id = 1001
        card.dirty = False
        bot.cards.save()

        # Approve with failing defer -> card untouched, no intent written.
        bad_approve = _make_interaction(
            channel=ch,
            user_id=12,
            custom_id=C.custom_id(C.APPROVE, card.keys[C.APPROVE]),
            fail_defer=True,
        )
        await bot.on_interaction(bad_approve)
        assert card.approved_by is None
        assert card.state == "draft"
        assert not any(k.startswith("omh/proj/intent/") for k in spool_store.objects)

        # Cancel confirm with failing edit_message -> card & confirm key untouched, no intent written.
        confirm_key = bot.cards.new_cancel_confirm_key(card)
        bot.cards.save()
        bad_confirm = _make_interaction(
            channel=ch,
            user_id=12,
            custom_id=C.custom_id(C.CANCEL_CONFIRM, confirm_key),
            fail_edit=True,
        )
        await bot.on_interaction(bad_confirm)
        assert card.cancelled_by is None
        assert card.state == "draft"
        assert confirm_key in bot.cards.buttons
        assert not any(k.startswith("omh/proj/intent/") for k in spool_store.objects)
        await bot.close()


async def test_s16_approve_disables_card_and_enqueues_approval_notice(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    ch = RecordingChannel(21)

    async with FakeWeftlineServer() as server:
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch})
        bot.bindings.bind(21, "proj", 11, state="ok")
        draft_text = _draft_md("r1", "aaaaaaaa")
        spool_store.put("omh/proj/drafts/r1.md", draft_text)
        bot.watcher.apply_draft_doc("proj", "r1", draft_text)
        bot.side_runs.items.clear()
        bot.side_runs.save()
        card = bot.cards.cards["proj/r1"]
        card.message_id = 1001
        card.dirty = False
        bot.cards.save()

        inter = _make_interaction(
            channel=ch,
            user_id=12,
            custom_id=C.custom_id(C.APPROVE, card.keys[C.APPROVE]),
        )
        await bot.on_interaction(inter)

        assert card.state == "approved"
        assert card.approved_by == 12
        assert any(k.startswith("omh/proj/intent/") for k in spool_store.objects)
        view = C.card_view(card)
        assert all(btn.disabled for btn in _view_buttons(view))
        assert any("已核准" in t and "<@12>" in t for t in _view_texts(view))
        assert len(bot.side_runs.items) == 1
        assert bot.side_runs.items[0].kind == "approval_notice"
        assert "CLI" in bot.side_runs.items[0].prompt
        await bot.close()


async def test_c2_request_changes_persisted_and_retried_when_weftline_down(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    ch = RecordingChannel(21)

    async with FakeWeftlineServer() as server:
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch})
        bot.bindings.bind(21, "proj", 11, state="ok")
        draft_text = _draft_md("r1", "aaaaaaaa")
        spool_store.put("omh/proj/drafts/r1.md", draft_text)
        bot.watcher.apply_draft_doc("proj", "r1", draft_text)
        bot.side_runs.items.clear()
        bot.side_runs.save()
        card = bot.cards.cards["proj/r1"]
        card.message_id = 1001
        card.dirty = False
        bot.cards.save()

        inter = _make_interaction(
            channel=ch,
            user_id=11,
            custom_id=C.custom_id(C.CHANGES, card.keys[C.CHANGES]),
        )
        # Weftline is NOT started yet -> press still succeeds and persists the request_changes item!
        await bot.on_interaction(inter)
        assert len(bot.side_runs.items) == 1
        assert bot.side_runs.items[0].kind == "request_changes"

        # Reload from disk to prove durability.
        reloaded = SideRunQueue.in_dir(tmp_path)
        reloaded.load()
        assert len(reloaded.items) == 1
        assert reloaded.items[0].kind == "request_changes"
        await bot.close()


def test_c3_confirm_key_digest_expiry_and_live_card_protection(tmp_path: Path) -> None:
    store = C.CardStore(tmp_path / "cards.json", max_button_keys=5)
    card = C.Card(project="proj", run="r1", guild_id=1, channel_id=21, user_id=11)
    store.cards[card.id] = card
    store.set_draft(card, digest="aaaaaaaa", title="T", covers=["req-1"], draft="body")
    live_keys = set(card.keys.values())

    now = 1000.0
    ck = store.new_cancel_confirm_key(card, now=now, ttl=60.0)
    assert store.is_confirm_valid(store.buttons[ck], card, now=now + 30.0)
    assert not store.is_confirm_valid(store.buttons[ck], card, now=now + 61.0)

    # Flood with extra keys -> live card's keys MUST survive eviction.
    for i in range(10):
        store.new_key({"kind": C.CANCEL_CONFIRM, "card": "other", "expires_at": now + 100}, now=now)
    assert live_keys.issubset(store.buttons.keys())

    # Revised draft invalidates previous confirm keys.
    ck2 = store.new_cancel_confirm_key(card, now=now, ttl=60.0)
    store.set_draft(card, digest="bbbbbbbb", title="T2", covers=["req-1"], draft="body2")
    assert ck2 not in store.buttons


# ---------------------------------------------------------------------------
# /settings, /plan, D6, triage failed/uncovered, unbound channel, steps
# ---------------------------------------------------------------------------


async def test_settings_bind_conflict_force_clear_and_registration_announcements(
    tmp_path: Path,
) -> None:
    spool_store = FakeSpoolStore()
    ch1 = RecordingChannel(21)
    ch2 = RecordingChannel(22)

    async with FakeWeftlineServer() as server:
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch1, 22: ch2})

        # 1. Bind proj in ch1 -> writes pending project.md & binds pending.
        i1 = _make_interaction(channel=ch1, user_id=11)
        await bot._handle_settings(i1, project="proj")
        assert bot.bindings.get_by_channel(21).state == "pending"  # type: ignore[union-attr]
        assert "omh/proj/project.md" in spool_store.objects

        # 2. Conflict in ch2 without force -> rejected naming <#21>.
        i2 = _make_interaction(channel=ch2, user_id=11)
        await bot._handle_settings(i2, project="proj")
        assert "<#21>" in i2.response.messages[0]["content"]

        # 3. Force bind in ch2 -> moves binding from ch1 to ch2.
        i3 = _make_interaction(channel=ch2, user_id=11)
        await bot._handle_settings(i3, project="proj", force=True)
        assert bot.bindings.get_by_channel(21) is None
        assert bot.bindings.get_by_channel(22).project == "proj"  # type: ignore[union-attr]

        # 4. Bridge writes state=ok -> watcher marks ok & enqueues registration_result side run.
        bot.watcher.apply_project_doc(
            "proj",
            format_frontmatter([("name", "proj"), ("state", "ok"), ("repo", "/repos/proj")]),
        )
        assert bot.bindings.is_ok("proj")
        assert bot.side_runs.items[-1].kind == "registration_result"
        assert "succeeded" in bot.side_runs.items[-1].prompt

        # 5. Clear binding in ch2.
        i4 = _make_interaction(channel=ch2, user_id=11)
        await bot._handle_settings(i4, clear=True)
        assert bot.bindings.get_by_channel(22) is None

        # 6. Registration error clears pending binding & announces error.
        i5 = _make_interaction(channel=ch1, user_id=11)
        await bot._handle_settings(i5, project="badproj")
        bot.watcher.apply_project_doc(
            "badproj",
            format_frontmatter([("name", "badproj"), ("state", "error"), ("error", "not a git repo")]),
        )
        assert bot.bindings.get_by_project("badproj") is None
        assert bot.side_runs.items[-1].kind == "registration_result"
        assert "not a git repo" in bot.side_runs.items[-1].prompt
        await bot.close()


async def test_plan_command_and_triage_failed_and_uncovered_announcements(tmp_path: Path) -> None:
    spool_store = FakeSpoolStore()
    spool_store.put("omh/proj/requests/req-1.md", "# Req 1\n")
    spool_store.put("omh/proj/requests/req-2.md", "# Req 2\n")
    ch = RecordingChannel(21)

    async with FakeWeftlineServer() as server:
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch})
        bot.bindings.bind(21, "proj", 11, state="ok")

        # /plan calls scribe_ops.plan_submit directly and posts submission + request IDs.
        i_plan = _make_interaction(channel=ch, user_id=12)
        await bot._handle_plan(i_plan)
        assert len(ch.sent) == 1
        assert "req-1" in ch.sent[0]["content"]
        assert "req-2" in ch.sent[0]["content"]

        # Status with uncovered + failed submissions -> side runs enqueued (runs ignored).
        status_md = (
            "---\n"
            "submissions:\n"
            "  \"01JFA000000000000000000001\":\n"
            "    state: done\n"
            "    uncovered: [req-2]\n"
            "  \"01JFA000000000000000000002\":\n"
            "    state: failed\n"
            "    reason: triage timed out\n"
            "runs:\n"
            "  r1:\n"
            "    state: running\n"
            "---\n"
        )
        assert bot.watcher.apply_status_doc("proj", status_md) is True
        kinds = [it.kind for it in bot.side_runs.items]
        assert kinds == ["triage_uncovered", "triage_failed"]
        # Re-applying same status.md does not duplicate notifications.
        assert bot.watcher.apply_status_doc("proj", status_md) is False
        await bot.close()


async def test_d6_on_guild_join_syncs_commands_and_unbound_messages_ignored(
    tmp_path: Path,
) -> None:
    spool_store = FakeSpoolStore()
    ch = RecordingChannel(21)

    async with FakeWeftlineServer() as server:
        bot = _make_bot(tmp_path, spool_store, server.url, {21: ch})
        synced: list[int] = []

        async def fake_sync(*, guild: Any) -> list[Any]:
            synced.append(guild.id)
            return []

        bot.tree.sync = fake_sync  # type: ignore[method-assign]
        await bot.on_guild_join(SimpleNamespace(id=99, name="NewGuild"))  # type: ignore[arg-type]
        assert synced == [99]

        # Message in unbound channel is ignored (no weftline run started).
        msg = SimpleNamespace(
            id=1,
            channel=ch,
            guild=ch.guild,
            author=SimpleNamespace(id=11, bot=False, display_name="A"),
            webhook_id=None,
            content="<@999> hello",
            mentions=[SimpleNamespace(id=999)],
            reference=None,
            attachments=[],
        )
        bot._connection.user = SimpleNamespace(id=999)
        await bot._handle_message(msg)  # type: ignore[arg-type]
        assert server.start_params == []

        # Unauthorized user button press gets NOT_ALLOWED_REPLY.
        unauth = _make_interaction(channel=ch, user_id=999, custom_id=C.custom_id(C.APPROVE, "k"))
        await bot.on_interaction(unauth)
        assert unauth.response.messages[0]["content"] == NOT_ALLOWED_REPLY
        await bot.close()


def test_steps_has_labels_for_all_v2_scribe_tools() -> None:
    expected = {
        "scribe.request_add",
        "scribe.request_list",
        "scribe.plan_submit",
        "scribe.project_status",
        "scribe.run_revise",
    }
    assert expected.issubset(S.TOOL_LABELS.keys())
    assert "scribe.run_approve" not in S.TOOL_LABELS


def test_corrupt_card_store_renamed_aside(tmp_path: Path) -> None:
    path = tmp_path / "cards.json"
    path.write_text("{corrupt json", encoding="utf-8")
    store = C.CardStore(path)
    store.load()
    assert store.cards == {}
    assert any(p.name.startswith("cards.json.corrupt.") for p in tmp_path.iterdir())


def test_stale_reply_constant_exists() -> None:
    assert "no longer active" in STALE_REPLY
    assert time.time() > 0
    assert json.dumps({"agent": AGENT})
