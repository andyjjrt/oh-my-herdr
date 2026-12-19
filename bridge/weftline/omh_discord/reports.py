"""Bridge news for Discord: run cards in the requester's channel, and background for the model.

One spool watcher per project (trigger.py's SpoolTrigger with the project's prefix), limited to
this plugin's sessions; trigger.py itself is not run beside the bot. Every document still becomes
a short report that the model gets as background named `omh` on that member's next turn. Drafts
and run states also update the run's card (cards.py): one message per run, edited in place, and a
separate message that mentions the requester only when a run needs them.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
from collections.abc import Awaitable, Callable, Mapping
from pathlib import Path
from typing import Any, Final

import discord
import httpx
from discord.utils import time_snowflake
from trigger import (
    SpoolTrigger,
    TriggerState,
    extract_title,
    pack_reports,
    parse_frontmatter,
)

from omh_discord.cards import (
    DRAFT_STATES,
    PING_STATES,
    STATE_LABELS,
    TERMINAL,
    Card,
    CardStore,
    Ping,
    Summary,
    card_id,
    card_view,
    draft_file,
)
from omh_discord.message import SessionAddress, parse_session, session_name
from omh_discord.render import DISCORD_ERRORS, error_label, split_message

logger = logging.getLogger(__name__)

_DIGEST_RE: Final = re.compile(r"^[0-9a-f]{8}$")
_RETRY_MIN, _RETRY_MAX = 2.0, 60.0
_IDLE_CHECK: Final = 5.0
PING_TEXT: Final[dict[str, str]] = {
    "alert": "needs attention: the lead raised an alert.",
    "gone": "lost its lead.",
    "approval_rejected": "was not approved by the bridge (the draft changed or the run ended).",
    "finished": "finished.",
}

# Starts the model's summary of a new draft; False when it should be tried again later.
Summarize = Callable[[Card, Summary], Awaitable[bool]]


def _covers(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(item) for item in raw]
    if isinstance(raw, str) and raw.strip():
        return [part.strip() for part in raw.split(",") if part.strip()]
    return []


def coverage_errors(body: str) -> list[str]:
    errors: list[str] = []
    in_errors = False
    for line in body.splitlines():
        stripped = line.strip()
        if stripped.lower() == "## errors":
            in_errors = True
        elif in_errors:
            if stripped.startswith("## "):
                break
            if stripped.startswith("- "):
                errors.append(stripped[2:].strip())
    return errors


def apply_document(
    cards: CardStore,
    project: str,
    address: SessionAddress,
    kind: str,
    batch: str,
    run_fallback: str,
    text: str,
) -> bool:
    """Update the cards from one new bridge document. Return whether anything changed.

    Raises ValueError (or a YAML error) for a document that cannot be read.
    """
    fm, body = parse_frontmatter(text)
    if kind == "draft":
        run = str(fm.get("run") or run_fallback)
        digest = str(fm.get("digest") or "")
        if not _DIGEST_RE.fullmatch(digest):
            return False
        cid = card_id(project, batch, run)
        card = cards.cards.get(cid)
        if card is None:
            card = Card(
                project=project,
                batch=batch,
                run=run,
                guild_id=address.guild_id,
                channel_id=address.channel_id,
                user_id=address.user_id,
            )
            cards.cards[cid] = card
        if cards.set_draft(
            card,
            digest=digest,
            title=extract_title(body, run),
            covers=_covers(fm.get("covers")),
            draft=body.lstrip("\n"),
        ):
            cards.summaries.append(
                Summary(card=cid, digest=digest, request_id=time_snowflake(discord.utils.utcnow()))
            )
        return True

    batch_cards = [
        card for card in cards.cards.values() if card.project == project and card.batch == batch
    ]
    if kind == "coverage":
        ok = fm.get("ok") is not False
        errors = [] if ok else coverage_errors(body)
        changed = False
        for card in batch_cards:
            if card.state in TERMINAL or (card.coverage_ok, card.coverage_errors) == (ok, errors):
                continue
            card.coverage_ok, card.coverage_errors, card.dirty = ok, errors, True
            changed = True
        return changed

    if kind == "status":
        runs = fm.get("runs")
        if not isinstance(runs, dict):
            return False
        changed = False
        for card in batch_cards:
            info = runs.get(card.run)
            if not isinstance(info, dict) or not isinstance(info.get("state"), str):
                continue
            state = info["state"]
            wave = None if info.get("wave") is None else str(info["wave"])
            approved = info.get("approved_digest")
            approved = str(approved) if approved else card.approved_digest
            if (card.state, card.wave, card.approved_digest) == (state, wave, approved):
                continue
            if state != card.state:
                if state in DRAFT_STATES:
                    card.approved_by = None  # the draft can be decided on again
                if state in PING_STATES:
                    cards.pings.append(
                        Ping(
                            channel_id=card.channel_id,
                            user_id=card.user_id,
                            text=f"{STATE_LABELS.get(state, state)} · **{card.title}** "
                            f"(`{card.run}`) {PING_TEXT[state]}",
                        )
                    )
            card.state, card.wave, card.approved_digest, card.dirty = state, wave, approved, True
            changed = True
        return changed
    return False


class ProjectWatch(SpoolTrigger):
    """One project's spool events: background for the model and the cards."""

    def __init__(
        self,
        *,
        project: str,
        plugin: str,
        cards: CardStore,
        changed: Callable[[], None],
        spool_url: str,
        spool_token: str,
        state: TriggerState,
    ) -> None:
        super().__init__(spool_url=spool_url, spool_token=spool_token, prefix=project, state=state)
        self.project = project
        self._plugin = plugin
        self._cards = cards
        self._changed = changed

    async def handle_document(
        self, http: httpx.AsyncClient, kind: str, batch: str, run_fallback: str, text: str
    ) -> None:
        await super().handle_document(http, kind, batch, run_fallback, text)
        if kind == "log":
            return
        session = await self.resolve_batch_session(http, batch)
        address = None if session is None else parse_session(session, self._plugin)
        if address is None:
            return  # a batch filed elsewhere (or not routed yet)
        if apply_document(self._cards, self.project, address, kind, batch, run_fallback, text):
            self._cards.save()
            self._changed()


class Reports:
    def __init__(
        self,
        client: discord.Client,
        *,
        plugin: str,
        projects: tuple[str, ...],
        spool_url: str,
        spool_token: str,
        state_dir: Path,
        summarize: Summarize,
    ) -> None:
        self._client = client
        self._plugin = plugin
        self._prefix = f"{plugin}/"
        self._summarize = summarize
        self.cards = CardStore(state_dir / "cards.json")
        self.cards.load()
        self._wake = asyncio.Event()
        self.watches: list[ProjectWatch] = []
        for project in projects:
            state = TriggerState(
                state_dir / f"spool-{project}.json", accepts=lambda s: s.startswith(self._prefix)
            )
            state.load()
            self.watches.append(
                ProjectWatch(
                    project=project,
                    plugin=plugin,
                    cards=self.cards,
                    changed=self.wake,
                    spool_url=spool_url,
                    spool_token=spool_token,
                    state=state,
                )
            )
        self._stop = asyncio.Event()
        self._tasks: list[asyncio.Task[None]] = []

    def start(self) -> None:
        self._tasks = [asyncio.create_task(w.poll_loop(self._stop)) for w in self.watches]
        self._tasks.append(asyncio.create_task(self._sync_loop()))

    def wake(self) -> None:
        self._wake.set()

    async def aclose(self) -> None:
        self._stop.set()
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks = []

    async def background(self, context: Mapping[str, Any]) -> dict[str, str]:
        """The reports queued for the member's session, for the run.before hook."""
        try:
            name = session_name(
                int(context["guild_id"]), int(context["channel_id"]), int(context["user_id"])
            )
        except (KeyError, TypeError, ValueError):
            return {}
        session = f"{self._prefix}{name}"
        reports: list[str] = []
        for watch in self.watches:
            if queued := watch.state.queues.pop(session, []):
                reports.extend(f"[{watch.project}] {report}" for report in queued)
                watch.state.save()
        return {"omh": pack_reports(reports)} if reports else {}

    # --- Discord -------------------------------------------------------------------------------

    async def _sync_loop(self) -> None:
        await self._client.wait_until_ready()
        delay = _RETRY_MIN
        while not self._stop.is_set():
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), timeout=_IDLE_CHECK)
            self._wake.clear()
            try:
                await self.sync()
            except _Retry as exc:
                logger.warning("Updating Discord failed, retrying in %.0fs: %s", delay, exc)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stop.wait(), timeout=delay)
                delay = min(_RETRY_MAX, delay * 2)
                self._wake.set()
                continue
            delay = _RETRY_MIN

    async def sync(self) -> None:
        """Post or edit the changed cards, then the pings, then start the summaries."""
        for card in [c for c in self.cards.cards.values() if c.dirty]:
            await self._post_card(card)
            card.dirty = False
            self.cards.save()
        while self.cards.pings:
            await self._ping(self.cards.pings[0])
            self.cards.pings.pop(0)
            self.cards.save()
        for summary in list(self.cards.summaries):
            card = self.cards.cards.get(summary.card)
            if card is not None and card.digest == summary.digest and card.message_id is not None:
                if not await self._summarize(card, summary):
                    continue  # weftline is away; the next pass tries again
            self.cards.summaries.remove(summary)
            self.cards.save()

    async def _channel(self, channel_id: int) -> Any | None:
        """The channel, or None when it is gone or the bot may not see it."""
        channel = self._client.get_channel(channel_id)
        if channel is not None:
            return channel
        try:
            return await self._client.fetch_channel(channel_id)
        except (discord.NotFound, discord.Forbidden) as exc:
            logger.warning("Channel %s refused (%s)", channel_id, error_label(exc))
            return None
        except DISCORD_ERRORS as exc:
            raise _Retry(error_label(exc)) from exc

    async def _post_card(self, card: Card) -> None:
        channel = await self._channel(card.channel_id)
        if channel is None:
            return
        files = [draft_file(card)] if card.draft else []
        try:
            if card.message_id is not None:
                try:
                    await channel.get_partial_message(card.message_id).edit(
                        view=card_view(card), attachments=files
                    )
                    return
                except discord.NotFound:
                    card.message_id = None  # deleted: post it again
                    files = [draft_file(card)] if card.draft else []
            sent = await channel.send(
                view=card_view(card),
                files=files,
                allowed_mentions=discord.AllowedMentions(
                    everyone=False, roles=False, users=[discord.Object(id=card.user_id)]
                ),
            )
            card.message_id = sent.id
        except discord.Forbidden as exc:
            logger.warning("May not post card %s: %s", card.id, error_label(exc))
        except DISCORD_ERRORS as exc:
            raise _Retry(error_label(exc)) from exc

    async def _ping(self, ping: Ping) -> None:
        channel = await self._channel(ping.channel_id)
        if channel is None:
            return
        mention = discord.AllowedMentions(
            everyone=False, roles=False, users=[discord.Object(id=ping.user_id)]
        )
        try:
            for chunk in split_message(f"<@{ping.user_id}> {ping.text}"):
                await channel.send(content=chunk, allowed_mentions=mention)
        except (discord.NotFound, discord.Forbidden) as exc:
            logger.warning("Dropping a ping: %s", error_label(exc))
        except DISCORD_ERRORS as exc:
            raise _Retry(error_label(exc)) from exc


class _Retry(Exception):
    pass
