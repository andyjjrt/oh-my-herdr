"""Persistent side-run queue (`side-runs.json`) for bot-initiated weftline runs.

Fixes:
- B1: draft summaries wait until their card has a `message_id` instead of being dropped.
- B2: every item gets a globally unique ULID `request_id` (`side-<ulid>`); `conflict`/`invalid`
  are terminal (logged and dropped, never retried forever).
- B3: `attempted` is persisted before the first `run.start`; retries pass `retried=True` so a
  `duplicate` reply attaches to the existing run and renders its output.
- B9: the sync loop catches every Exception, logs it, and backs off instead of dying.
- B10: per-item `attempts` and `next_retry_at` backoff so one failing item never blocks others.
- C2: Request changes side runs are persisted here and retried if weftline is briefly down.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import secrets
import tempfile
import time
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass, fields
from pathlib import Path
from typing import Final, Literal

from omh_discord import cards as C
from omh_discord.scribe_ops import new_ulid

logger = logging.getLogger(__name__)

SIDE_RUNS_FILENAME: Final = "side-runs.json"
_SCHEMA_VERSION: Final = 1
_DEFAULT_MAX_ATTEMPTS: Final = 20
_DEFAULT_BASE_BACKOFF: Final = 2.0
_DEFAULT_MAX_BACKOFF: Final = 60.0
_LOOP_IDLE_INTERVAL: Final = 5.0

SideRunKind = Literal[
    "draft_summary",
    "approval_notice",
    "triage_failed",
    "triage_uncovered",
    "registration_result",
    "request_changes",
]
StartOutcome = Literal["started", "retry", "terminal", "wait"]

VALID_KINDS: Final = frozenset(
    {
        "draft_summary",
        "approval_notice",
        "triage_failed",
        "triage_uncovered",
        "registration_result",
        "request_changes",
    }
)


@dataclass(slots=True)
class SideRunItem:
    id: str
    kind: SideRunKind
    project: str
    guild_id: int
    channel_id: int
    user_id: int
    prompt: str
    request_id: str
    pending_id: int
    card_id: str | None = None
    digest: str | None = None
    reply_to: int | None = None
    attempted: bool = False
    attempts: int = 0
    next_retry_at: float = 0.0


def _rename_corrupt(path: Path) -> Path | None:
    target = path.with_name(f"{path.name}.corrupt.{time.time_ns()}")
    try:
        os.replace(path, target)
        return target
    except OSError:
        logger.warning("Failed to rename corrupt side-runs store %s", path, exc_info=True)
        return None


class SideRunQueue:
    """Durable, atomic queue of bot-initiated weftline side runs."""

    def __init__(
        self,
        path: Path,
        *,
        max_attempts: int = _DEFAULT_MAX_ATTEMPTS,
        base_backoff: float = _DEFAULT_BASE_BACKOFF,
        max_backoff: float = _DEFAULT_MAX_BACKOFF,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.path = Path(path)
        self._max_attempts = max(1, max_attempts)
        self._base_backoff = max(0.0, base_backoff)
        self._max_backoff = max(self._base_backoff, max_backoff)
        self._clock = clock
        self.items: list[SideRunItem] = []

    @classmethod
    def in_dir(cls, state_dir: Path, **kwargs: object) -> SideRunQueue:
        return cls(Path(state_dir) / SIDE_RUNS_FILENAME, **kwargs)  # type: ignore[arg-type]

    def load(self) -> None:
        try:
            raw_text = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return
        except OSError as exc:
            logger.warning("Side-run store %s unreadable (%s); starting empty", self.path, exc)
            return

        try:
            data = json.loads(raw_text)
            if not isinstance(data, dict) or data.get("version") != _SCHEMA_VERSION:
                raise ValueError("unsupported side-runs store schema")
            raw_items = data.get("items")
            if not isinstance(raw_items, list):
                raise TypeError("items must be a list")
        except (ValueError, TypeError) as exc:
            logger.warning(
                "Corrupt side-run store %s (%s); renaming aside and starting empty",
                self.path,
                exc,
            )
            _rename_corrupt(self.path)
            return

        known = {f.name for f in fields(SideRunItem)}
        loaded: list[SideRunItem] = []
        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            if raw.get("kind") not in VALID_KINDS:
                continue
            with contextlib.suppress(TypeError, ValueError):
                loaded.append(SideRunItem(**{k: v for k, v in raw.items() if k in known}))
        self.items = loaded

    def save(self) -> None:
        payload = {
            "version": _SCHEMA_VERSION,
            "items": [asdict(item) for item in self.items],
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(
            dir=self.path.parent, prefix=f".{self.path.name}.", suffix=".tmp"
        )
        closed = False
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                closed = True
                json.dump(payload, handle, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self.path)
        except BaseException:
            if not closed:
                with contextlib.suppress(OSError):
                    os.close(fd)
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise

    def enqueue(
        self,
        *,
        kind: SideRunKind,
        project: str,
        guild_id: int,
        channel_id: int,
        user_id: int,
        prompt: str,
        card_id: str | None = None,
        digest: str | None = None,
        reply_to: int | None = None,
    ) -> SideRunItem:
        """Append a new side run with a fresh ULID request_id (B2) and persist."""
        if kind == "draft_summary" and card_id is not None:
            # Replace any older pending summary for the same card so revised drafts
            # supersede unstarted summaries.
            self.items = [
                it
                for it in self.items
                if not (it.kind == "draft_summary" and it.card_id == card_id)
            ]
        uid = new_ulid()
        item = SideRunItem(
            id=uid,
            kind=kind,
            project=project,
            guild_id=guild_id,
            channel_id=channel_id,
            user_id=user_id,
            prompt=prompt,
            request_id=f"side-{uid}",
            pending_id=secrets.randbits(62) | 1,
            card_id=card_id,
            digest=digest,
            reply_to=reply_to,
        )
        self.items.append(item)
        self.save()
        return item

    def cancel_for_project(self, project: str, *, keep_channel: int | None = None) -> int:
        """Remove every unstarted side run for `project` (it was unbound or moved).

        `keep_channel` keeps the items already aimed at that channel (the project's new one).
        Items already attempted are left alone: their weftline run may be in flight.
        """
        before = len(self.items)
        self.items = [
            it
            for it in self.items
            if not (
                it.project == project
                and not it.attempted
                and (keep_channel is None or it.channel_id != keep_channel)
            )
        ]
        removed = before - len(self.items)
        if removed:
            self.save()
        return removed

    async def process_due(
        self,
        starter: Callable[[SideRunItem, bool], Awaitable[StartOutcome]],
        *,
        cards: C.CardStore | None = None,
    ) -> int:
        """Attempt all due side-run items without letting one failure block others (B10).

        Returns the number of items successfully started.
        """
        now = self._clock()
        started = 0
        changed = False
        keep: list[SideRunItem] = []
        snapshot = list(self.items)
        snapshot_ids = {it.id for it in snapshot}

        for item in snapshot:
            # B1: For draft summaries, check card readiness and freshness.
            if item.card_id is not None and cards is not None:
                card = cards.cards.get(item.card_id)
                if item.kind == "draft_summary":
                    if (
                        card is None
                        or not card.is_live()
                        or (item.digest is not None and card.digest != item.digest)
                    ):
                        changed = True
                        continue  # stale summary; drop
                    if card.message_id is None:
                        keep.append(item)  # B1: wait until card is posted
                        continue
                if card is not None and item.reply_to is None and card.message_id is not None:
                    item.reply_to = card.message_id
                    changed = True

            # B10: Skip items still in backoff without blocking later items.
            if item.next_retry_at > now:
                keep.append(item)
                continue

            # B3: Persist `attempted = True` BEFORE calling run.start.
            was_attempted = item.attempted
            item.attempted = True
            item.attempts += 1
            self.save()

            try:
                outcome = await starter(item, was_attempted)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Side-run starter failed for %s (%s)", item.id, item.kind)
                outcome = "retry"

            if outcome == "started":
                started += 1
                changed = True
                continue
            if outcome == "terminal":
                logger.warning(
                    "Dropping side run %s (%s, project=%s) after terminal refusal",
                    item.id,
                    item.kind,
                    item.project,
                )
                changed = True
                continue
            if outcome == "wait":
                item.attempted = was_attempted
                item.attempts = max(0, item.attempts - 1)
                keep.append(item)
                changed = True
                continue

            # outcome == "retry"
            if item.attempts >= self._max_attempts:
                logger.warning(
                    "Dropping side run %s (%s, project=%s) after %d attempts",
                    item.id,
                    item.kind,
                    item.project,
                    item.attempts,
                )
                changed = True
                continue

            delay = min(
                self._base_backoff * (2 ** max(0, item.attempts - 1)),
                self._max_backoff,
            )
            item.next_retry_at = self._clock() + delay
            keep.append(item)
            changed = True

        # Preserve any new items enqueued concurrently while awaiting `starter`.
        for it in self.items:
            if it.id not in snapshot_ids:
                keep.append(it)

        self.items = keep
        if changed:
            self.save()
        return started


async def run_sync_loop(
    step: Callable[[], Awaitable[None]],
    wake: asyncio.Event,
    *,
    idle_interval: float = _LOOP_IDLE_INTERVAL,
    base_backoff: float = _DEFAULT_BASE_BACKOFF,
    max_backoff: float = _DEFAULT_MAX_BACKOFF,
) -> None:
    """Run `step` whenever `wake` is set or `idle_interval` elapses.

    B9: catches every Exception (except CancelledError), logs the traceback, and backs off
    exponentially so the sync loop never dies silently.
    """
    backoff = base_backoff
    while True:
        try:
            await step()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Sync loop error; backing off %.1fs", backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, max_backoff)
            continue
        backoff = base_backoff
        wake.clear()
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(wake.wait(), timeout=idle_interval)
