"""Draft cards (v2): one Discord message per unapproved draft run, with Approve / Request changes / Cancel.

After approval or cancellation, buttons are disabled and the plugin stops tracking the run.
Buttons carry `omh:<kind>:<key>` custom IDs persisted in `cards.json` (written atomically;
corrupt files are renamed aside). Cancel-confirm keys are bound to the card's digest with an
expiry, and live cards' button keys are protected from eviction (C3).
"""

from __future__ import annotations

import contextlib
import io
import json
import logging
import os
import secrets
import tempfile
import time
from dataclasses import asdict, dataclass, field, fields
from pathlib import Path
from typing import Any, Final

import discord

logger = logging.getLogger(__name__)

APPROVE: Final = "a"
CHANGES: Final = "r"
CANCEL: Final = "c"
CANCEL_CONFIRM: Final = "x"
PLAN: Final = "p"  # retired; kept parseable so old buttons tell members to use /plan
KINDS: Final = frozenset({APPROVE, CHANGES, CANCEL, CANCEL_CONFIRM, PLAN})

DECIDED_STATES: Final = frozenset({"approved", "cancelled"})

STATE_LABELS: Final[dict[str, str]] = {
    "draft": "📝 Draft",
    "approved": "✅ 已核准",
    "cancelled": "🛑 已取消",
}
_COLOURS: Final[dict[str, int]] = {
    "draft": 0x5865F2,
    "approved": 0x57F287,
    "cancelled": 0xED4245,
}
DRAFT_FILE: Final = "draft.md"
_MAX_DRAFT_BYTES: Final = 256 * 1024
_MAX_TITLE: Final = 200
_MAX_BUTTON_KEYS: Final = 2000
CANCEL_CONFIRM_TTL: Final = 15 * 60.0  # 15 minutes


def card_id(project: str, run: str) -> str:
    return f"{project}/{run}"


@dataclass(slots=True)
class Card:
    project: str
    run: str
    guild_id: int
    channel_id: int
    # Session owner (the /plan invoker or channel's bound_by user).
    user_id: int
    message_id: int | None = None
    title: str = ""
    digest: str | None = None
    covers: list[str] = field(default_factory=list)
    submission: str | None = None
    state: str = "draft"
    approved_by: int | None = None
    approved_digest: str | None = None
    cancelled_by: int | None = None
    # The mirrored draft body, attached to the card as draft.md.
    draft: str = ""
    # Button keys of the current draft: kind -> key.
    keys: dict[str, str] = field(default_factory=dict)
    dirty: bool = True

    @property
    def id(self) -> str:
        return card_id(self.project, self.run)

    def is_live(self) -> bool:
        return self.state == "draft" and self.approved_by is None and self.cancelled_by is None

    def can_decide(self) -> bool:
        return self.is_live() and self.digest is not None

    def can_cancel(self) -> bool:
        return self.is_live()


def _rename_corrupt(path: Path) -> Path | None:
    target = path.with_name(f"{path.name}.corrupt.{time.time_ns()}")
    try:
        os.replace(path, target)
        return target
    except OSError:
        logger.warning("Failed to rename corrupt card store %s", path, exc_info=True)
        return None


class CardStore:
    """Draft cards and button keys; one JSON file, written atomically."""

    def __init__(self, path: Path, *, max_button_keys: int = _MAX_BUTTON_KEYS) -> None:
        self.path = path
        self._max_button_keys = max(1, max_button_keys)
        self.cards: dict[str, Card] = {}
        self.buttons: dict[str, dict[str, Any]] = {}

    def load(self) -> None:
        try:
            raw_text = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return
        except OSError as exc:
            logger.warning("Card store %s unreadable (%s); starting empty", self.path, exc)
            return

        try:
            data = json.loads(raw_text)
            if not isinstance(data, dict):
                raise TypeError("card store root must be an object")
        except (ValueError, TypeError) as exc:
            logger.warning(
                "Corrupt card store %s (%s); renaming aside and starting empty", self.path, exc
            )
            _rename_corrupt(self.path)
            return

        known = {f.name for f in fields(Card)}
        raw_cards = data.get("cards")
        if isinstance(raw_cards, dict):
            for raw in raw_cards.values():
                if isinstance(raw, dict):
                    with contextlib.suppress(TypeError, ValueError):
                        card = Card(**{k: v for k, v in raw.items() if k in known})
                        if card.message_id is None and card.state not in DECIDED_STATES:
                            card.dirty = True
                        self.cards[card.id] = card

        buttons = data.get("buttons")
        if isinstance(buttons, dict):
            self.buttons = {
                str(k): v
                for k, v in buttons.items()
                if isinstance(v, dict) and v.get("kind") != PLAN
            }

    def save(self) -> None:
        payload = {
            "cards": {cid: asdict(card) for cid, card in self.cards.items()},
            "buttons": self.buttons,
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

    def _protected_keys(self) -> set[str]:
        protected: set[str] = set()
        for card in self.cards.values():
            if card.is_live():
                protected.update(card.keys.values())
        return protected

    def prune_buttons(self, *, now: float | None = None) -> None:
        """Remove expired cancel-confirm keys first, then evict oldest non-live keys (C3)."""
        ts = time.time() if now is None else now
        expired = [
            k
            for k, v in self.buttons.items()
            if v.get("kind") == CANCEL_CONFIRM
            and isinstance(v.get("expires_at"), (int, float))
            and float(v["expires_at"]) <= ts
        ]
        for k in expired:
            self.buttons.pop(k, None)

        if len(self.buttons) <= self._max_button_keys:
            return

        protected = self._protected_keys()
        for k in list(self.buttons.keys()):
            if len(self.buttons) <= self._max_button_keys:
                break
            if k not in protected:
                self.buttons.pop(k, None)

    def new_key(self, entry: dict[str, Any], *, now: float | None = None) -> str:
        key = secrets.token_urlsafe(9).replace("-", "a").replace("_", "b")
        self.buttons[key] = entry
        self.prune_buttons(now=now)
        return key

    def new_cancel_confirm_key(
        self, card: Card, *, now: float | None = None, ttl: float = CANCEL_CONFIRM_TTL
    ) -> str:
        """Create a cancel-confirm key bound to the card's current digest with an expiry (C3)."""
        ts = time.time() if now is None else now
        return self.new_key(
            {
                "kind": CANCEL_CONFIRM,
                "card": card.id,
                "digest": card.digest,
                "expires_at": ts + ttl,
            },
            now=ts,
        )

    def pop_key(self, key: str) -> dict[str, Any] | None:
        """Remove a button key and immediately persist the store (C3)."""
        entry = self.buttons.pop(key, None)
        if entry is not None:
            self.save()
        return entry

    def is_confirm_valid(
        self, entry: dict[str, Any], card: Card, *, now: float | None = None
    ) -> bool:
        """Return True iff a cancel-confirm entry matches the card's digest and has not expired."""
        ts = time.time() if now is None else now
        if entry.get("kind") != CANCEL_CONFIRM:
            return False
        if entry.get("digest") != card.digest:
            return False
        expires_at = entry.get("expires_at")
        if not isinstance(expires_at, (int, float)):
            return False
        return float(expires_at) > ts

    def card_of(self, key: str) -> Card | None:
        entry = self.buttons.get(key)
        if entry is None or not isinstance(entry.get("card"), str):
            return None
        return self.cards.get(entry["card"])

    def set_draft(
        self,
        card: Card,
        *,
        digest: str,
        title: str,
        covers: list[str],
        draft: str,
        submission: str | None = None,
    ) -> bool:
        """Record a new or revised draft. Return True iff the digest changed."""
        title = " ".join(title.split())[:_MAX_TITLE] or card.run
        new = digest != card.digest
        card.title = title
        card.covers = list(covers)
        if submission is not None:
            card.submission = submission
        card.draft = draft.encode("utf-8")[:_MAX_DRAFT_BYTES].decode("utf-8", "ignore")
        if new:
            for key in card.keys.values():
                self.buttons.pop(key, None)
            # Invalidate any stale cancel-confirm keys for this card.
            for k in [
                k
                for k, v in self.buttons.items()
                if v.get("kind") == CANCEL_CONFIRM and v.get("card") == card.id
            ]:
                self.buttons.pop(k, None)
            card.digest = digest
            card.state = "draft"
            card.approved_by = None
            card.approved_digest = None
            card.cancelled_by = None
            card.keys = {
                kind: self.new_key({"kind": kind, "card": card.id, "digest": digest})
                for kind in (APPROVE, CHANGES, CANCEL)
            }
        card.dirty = True
        return new


def custom_id(kind: str, key: str) -> str:
    return f"omh:{kind}:{key}"


def parse_custom_id(value: str) -> tuple[str, str] | None:
    parts = value.split(":")
    if len(parts) != 3 or parts[0] != "omh" or parts[1] not in KINDS or not parts[2].isalnum():
        return None
    return parts[1], parts[2]


def _line(text: str) -> str:
    return " ".join(text.replace("`", "'").split())


def card_text(card: Card) -> list[str]:
    """The card's text blocks, top to bottom (draft-only)."""
    label = STATE_LABELS.get(card.state, card.state)
    head = (
        f"### {_line(card.title or card.run)}\n"
        f"-# `{card.project}` · run `{card.run}` · for <@{card.user_id}>"
    )
    facts = [f"**{label}**"]
    if card.digest:
        facts.append(f"digest `{card.digest}`")
    covers = ", ".join(f"`{_line(c)}`" for c in card.covers) or "none"
    body = [" · ".join(facts), f"Covers: {covers}"]
    if card.approved_by is not None:
        body.append(f"✅ 已核准（by <@{card.approved_by}>）")
    if card.cancelled_by is not None:
        body.append(f"🛑 已取消（by <@{card.cancelled_by}>）")
    return [head, "\n".join(body)]


def card_view(card: Card) -> discord.ui.LayoutView:
    view = discord.ui.LayoutView(timeout=None)
    container = discord.ui.Container(accent_colour=_COLOURS.get(card.state, 0x99AAB5))
    for text in card_text(card):
        container.add_item(discord.ui.TextDisplay(text))
    if card.draft:
        container.add_item(discord.ui.File(f"attachment://{DRAFT_FILE}"))
    buttons = _card_buttons(card)
    if buttons:
        container.add_item(discord.ui.Separator())
        container.add_item(discord.ui.ActionRow(*buttons))
    view.add_item(container)
    return view


def _card_buttons(card: Card) -> list[discord.ui.Button[Any]]:
    decide = card.can_decide()
    cancel = card.can_cancel()
    return [
        discord.ui.Button(
            style=discord.ButtonStyle.success,
            label="Approve",
            emoji="✅",
            disabled=not decide or APPROVE not in card.keys,
            custom_id=custom_id(APPROVE, card.keys.get(APPROVE, "none")),
        ),
        discord.ui.Button(
            style=discord.ButtonStyle.secondary,
            label="Request changes",
            emoji="✏️",
            disabled=not decide or CHANGES not in card.keys,
            custom_id=custom_id(CHANGES, card.keys.get(CHANGES, "none")),
        ),
        discord.ui.Button(
            style=discord.ButtonStyle.danger,
            label="Cancel",
            emoji="🛑",
            disabled=not cancel or CANCEL not in card.keys,
            custom_id=custom_id(CANCEL, card.keys.get(CANCEL, "none")),
        ),
    ]


def draft_file(card: Card) -> discord.File:
    return discord.File(io.BytesIO(card.draft.encode("utf-8")), filename=DRAFT_FILE)


def confirm_cancel_view(key: str) -> discord.ui.View:
    view = discord.ui.View(timeout=None)
    view.add_item(
        discord.ui.Button(
            style=discord.ButtonStyle.danger,
            label="Yes, cancel this draft",
            custom_id=custom_id(CANCEL_CONFIRM, key),
        )
    )
    return view
