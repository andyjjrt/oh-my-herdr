"""Run cards: one Discord message per run, edited as the run moves on, with its buttons.

A card is drawn from its state alone (`view`), so the bot can redraw it after a restart. Buttons
carry `omh:<kind>:<key>` custom IDs; the key names an entry in the store (`buttons`), because
Discord allows 100 characters and a batch and run ID may each be 80. The bot handles every press
in `on_interaction`, so no view object has to survive a restart.
"""

from __future__ import annotations

import contextlib
import io
import json
import logging
import os
import secrets
import tempfile
from dataclasses import asdict, dataclass, field, fields
from pathlib import Path
from typing import Any, Final

import discord

logger = logging.getLogger(__name__)

APPROVE: Final = "a"
CHANGES: Final = "r"
CANCEL: Final = "c"
CANCEL_CONFIRM: Final = "x"
PLAN: Final = "p"
KINDS: Final = frozenset({APPROVE, CHANGES, CANCEL, CANCEL_CONFIRM, PLAN})

TERMINAL: Final = frozenset({"finished", "closed", "cancelled", "gone"})
# States in which a draft may still be approved or changed.
DRAFT_STATES: Final = frozenset({"draft", "approval_rejected"})
# Worth a separate message that mentions the requester.
PING_STATES: Final = frozenset({"alert", "gone", "approval_rejected", "finished"})

STATE_LABELS: Final[dict[str, str]] = {
    "draft": "📝 Draft",
    "queued": "⏳ Queued",
    "launching": "🚀 Starting",
    "approved": "✅ Approved",
    "running": "⚙️ Running",
    "alert": "⚠️ Needs attention",
    "finished": "🏁 Finished",
    "closed": "📕 Closed",
    "cancelled": "🛑 Cancelled",
    "gone": "💀 Lead gone",
    "approval_rejected": "❌ Approval rejected",
}
_COLOURS: Final[dict[str, int]] = {
    "draft": 0x5865F2,
    "queued": 0x99AAB5,
    "launching": 0x57F287,
    "approved": 0x57F287,
    "running": 0x3BA55C,
    "alert": 0xFEE75C,
    "finished": 0x2D7D46,
    "closed": 0x4F545C,
    "cancelled": 0xED4245,
    "gone": 0xED4245,
    "approval_rejected": 0xED4245,
}
DRAFT_FILE: Final = "draft.md"
_MAX_DRAFT_BYTES: Final = 256 * 1024
_MAX_TITLE: Final = 200
_MAX_ERRORS: Final = 8
_MAX_BUTTON_KEYS: Final = 2000


def card_id(project: str, batch: str, run: str) -> str:
    return f"{project}/{batch}/{run}"


@dataclass(slots=True)
class Card:
    project: str
    batch: str
    run: str
    guild_id: int
    channel_id: int
    # The requester: whose session filed the batch. Bridge news mentions them.
    user_id: int
    message_id: int | None = None
    title: str = ""
    digest: str | None = None
    covers: list[str] = field(default_factory=list)
    state: str = "draft"
    wave: str | None = None
    coverage_ok: bool | None = None
    coverage_errors: list[str] = field(default_factory=list)
    approved_by: int | None = None
    approved_digest: str | None = None
    cancelled_by: int | None = None
    # The mirrored draft as it was, attached to the card as draft.md.
    draft: str = ""
    # Button keys of the current draft: kind -> key.
    keys: dict[str, str] = field(default_factory=dict)
    dirty: bool = True

    @property
    def id(self) -> str:
        return card_id(self.project, self.batch, self.run)

    def can_decide(self) -> bool:
        return self.state in DRAFT_STATES and self.digest is not None and self.approved_by is None

    def can_cancel(self) -> bool:
        return self.state not in TERMINAL and self.cancelled_by is None


@dataclass(slots=True)
class Ping:
    channel_id: int
    user_id: int
    text: str


@dataclass(slots=True)
class Summary:
    """A run that has the model summarise a new draft, replying to its card."""

    card: str
    digest: str
    # The run's request ID; the same on every try, so a retry never starts a second run.
    request_id: int


class CardStore:
    """Cards, button keys, and the messages still to send; one JSON file, written atomically."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.cards: dict[str, Card] = {}
        self.buttons: dict[str, dict[str, Any]] = {}
        self.pings: list[Ping] = []
        self.summaries: list[Summary] = []

    def load(self) -> None:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except (OSError, ValueError) as exc:
            logger.warning("Card store %s unreadable (%s); starting empty", self.path, exc)
            return
        if not isinstance(data, dict):
            return
        known = {f.name for f in fields(Card)}
        for raw in (data.get("cards") or {}).values():
            if isinstance(raw, dict):
                with contextlib.suppress(TypeError, ValueError):
                    card = Card(**{k: v for k, v in raw.items() if k in known})
                    self.cards[card.id] = card
        buttons = data.get("buttons")
        if isinstance(buttons, dict):
            self.buttons = {str(k): v for k, v in buttons.items() if isinstance(v, dict)}
        for raw in data.get("pings") or []:
            with contextlib.suppress(TypeError, ValueError):
                self.pings.append(Ping(**raw))
        for raw in data.get("summaries") or []:
            with contextlib.suppress(TypeError, ValueError):
                self.summaries.append(Summary(**raw))

    def save(self) -> None:
        payload = {
            "cards": {cid: asdict(card) for cid, card in self.cards.items()},
            "buttons": self.buttons,
            "pings": [asdict(p) for p in self.pings],
            "summaries": [asdict(s) for s in self.summaries],
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.path.parent, prefix=f".{self.path.name}.", suffix=".tmp")
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self.path)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise

    def new_key(self, entry: dict[str, Any]) -> str:
        key = secrets.token_urlsafe(9).replace("-", "a").replace("_", "b")
        self.buttons[key] = entry
        while len(self.buttons) > _MAX_BUTTON_KEYS:
            del self.buttons[next(iter(self.buttons))]
        return key

    def card_of(self, key: str) -> Card | None:
        entry = self.buttons.get(key)
        if entry is None or not isinstance(entry.get("card"), str):
            return None
        return self.cards.get(entry["card"])

    def set_draft(self, card: Card, *, digest: str, title: str, covers: list[str], draft: str) -> bool:
        """Record a new draft. Return whether it is new (old buttons then stop working)."""
        title = " ".join(title.split())[:_MAX_TITLE] or card.run
        new = digest != card.digest
        card.title, card.covers = title, covers
        card.draft = draft.encode("utf-8")[:_MAX_DRAFT_BYTES].decode("utf-8", "ignore")
        if new:
            for key in card.keys.values():
                self.buttons.pop(key, None)
            card.digest = digest
            card.approved_by = None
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
    """The card's text blocks, top to bottom."""
    label = STATE_LABELS.get(card.state, card.state)
    wave = f" · wave {card.wave}" if card.wave and card.state in {"running", "alert"} else ""
    head = (
        f"### {_line(card.title or card.run)}\n"
        f"-# `{card.project}` · batch `{card.batch}` · run `{card.run}` · for <@{card.user_id}>"
    )
    facts = [f"**{label}**{wave}"]
    if card.digest:
        facts.append(f"digest `{card.digest}`")
    covers = ", ".join(f"`{_line(c)}`" for c in card.covers) or "none"
    body = [" · ".join(facts), f"Covers: {covers}"]
    if card.coverage_ok is False:
        errors = "\n".join(f"- {_line(e)}" for e in card.coverage_errors[:_MAX_ERRORS])
        body.append(f"⚠️ **Coverage check failed**\n{errors}".rstrip())
    if card.approved_by is not None:
        body.append(f"✅ Approved by <@{card.approved_by}> (digest `{card.approved_digest}`)")
    if card.cancelled_by is not None:
        body.append(f"🛑 Cancel requested by <@{card.cancelled_by}>")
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
    if card.state in TERMINAL:
        return []
    decide = card.can_decide()
    out: list[discord.ui.Button[Any]] = []
    if card.state in DRAFT_STATES or card.approved_by is not None:
        out.append(
            discord.ui.Button(
                style=discord.ButtonStyle.success,
                label="Approve",
                emoji="✅",
                disabled=not decide or APPROVE not in card.keys,
                custom_id=custom_id(APPROVE, card.keys.get(APPROVE, "none")),
            )
        )
        out.append(
            discord.ui.Button(
                style=discord.ButtonStyle.secondary,
                label="Request changes",
                emoji="✏️",
                disabled=not decide or CHANGES not in card.keys,
                custom_id=custom_id(CHANGES, card.keys.get(CHANGES, "none")),
            )
        )
    out.append(
        discord.ui.Button(
            style=discord.ButtonStyle.danger,
            label="Cancel",
            emoji="🛑",
            disabled=not card.can_cancel() or CANCEL not in card.keys,
            custom_id=custom_id(CANCEL, card.keys.get(CANCEL, "none")),
        )
    )
    return out


def draft_file(card: Card) -> discord.File:
    return discord.File(io.BytesIO(card.draft.encode("utf-8")), filename=DRAFT_FILE)


def plan_view(key: str, count: int, *, done: str | None = None) -> discord.ui.View:
    """The button under an answer that filed requests; `done` replaces it once used."""
    view = discord.ui.View(timeout=None)
    view.add_item(
        discord.ui.Button(
            style=discord.ButtonStyle.secondary if done else discord.ButtonStyle.primary,
            label=(done or f"Plan these requests ({count})")[:80],
            emoji="📦",
            disabled=done is not None,
            custom_id=custom_id(PLAN, key),
        )
    )
    return view


def confirm_cancel_view(key: str) -> discord.ui.View:
    view = discord.ui.View(timeout=None)
    view.add_item(
        discord.ui.Button(
            style=discord.ButtonStyle.danger,
            label="Yes, cancel this run",
            custom_id=custom_id(CANCEL_CONFIRM, key),
        )
    )
    return view
