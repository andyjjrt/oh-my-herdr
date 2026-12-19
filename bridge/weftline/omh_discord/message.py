"""Parse Discord messages into chat turns.

Ported from andyjjrt/rosetta (rosetta/chat/message.py) without attachments and voice channels.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Final

import discord

QUOTE_LIMIT: Final = 2000
QUOTE_TRUNCATED_MARKER: Final = "… [truncated]"
_QUOTE_TAG: Final = "quoted-message"
# Core puts bridge reports into a <background> block.
_TAG_LOOKALIKE: Final = re.compile(
    rf"<(\s*/?\s*(?:{re.escape(_QUOTE_TAG)}|background))",
    re.IGNORECASE,
)
_WHITESPACE_EXCEPT_NEWLINE: Final = re.compile(r"[ \t\f\v\r]+")


@dataclass(frozen=True, slots=True)
class ParsedMessage:
    message_id: int
    guild_id: int
    channel_id: int
    # The channel the allowlist is checked against: a thread's parent.
    policy_channel_id: int
    user_id: int
    text: str

    @property
    def session(self) -> str:
        """The session name; core calls it `discord/<name>` (see session_name / parse_session)."""
        return session_name(self.guild_id, self.channel_id, self.user_id)

    @property
    def context(self) -> dict[str, str]:
        return {
            "user_id": str(self.user_id),
            "guild_id": str(self.guild_id),
            "channel_id": str(self.channel_id),
            "message_id": str(self.message_id),
        }

    @property
    def metadata(self) -> dict[str, str]:
        return {
            "channel_id": str(self.channel_id),
            "message_id": str(self.message_id),
        }


def session_name(guild_id: int, channel_id: int, user_id: int) -> str:
    return f"{guild_id}:{channel_id}:{user_id}"


@dataclass(frozen=True, slots=True)
class SessionAddress:
    guild_id: int
    channel_id: int
    user_id: int


def parse_session(session: str, plugin: str) -> SessionAddress | None:
    """Read a core session ID (`<plugin>/<guild>:<channel>:<user>`) back into IDs."""
    prefix = f"{plugin}/"
    if not session.startswith(prefix):
        return None
    parts = session[len(prefix) :].split(":")
    if len(parts) != 3 or not all(p.isascii() and p.isdigit() for p in parts):
        return None
    guild_id, channel_id, user_id = (int(p) for p in parts)
    return SessionAddress(guild_id=guild_id, channel_id=channel_id, user_id=user_id)


@dataclass(frozen=True, slots=True)
class _ReplyContext:
    author_id: int
    content: str


def parse_message(message: discord.Message, bot_user_id: int) -> ParsedMessage | None:
    """A mention of the bot or a reply to it, in a server; None for anything else."""
    if message.guild is None or message.author.bot or message.webhook_id is not None:
        return None

    reply = _reply_context(message)
    user_text = _strip_bot_mentions(message.content, bot_user_id)
    if user_text is None:
        if reply is None or reply.author_id != bot_user_id:
            return None
        user_text = _normalize_user_text(message.content)
    if not user_text:
        return None

    text = _format_text(
        user_text, reply if reply and reply.author_id != bot_user_id else None
    )
    return ParsedMessage(
        message_id=message.id,
        guild_id=message.guild.id,
        channel_id=message.channel.id,
        policy_channel_id=policy_channel_id(message.channel),
        user_id=message.author.id,
        text=text,
    )


def _strip_bot_mentions(content: str, bot_user_id: int) -> str | None:
    exact_mention = rf"<@!?{bot_user_id}>"
    if re.search(exact_mention, content) is None:
        return None
    mention_with_padding = re.compile(rf"[ \t\r\n\f\v]*{exact_mention}[ \t\r\n\f\v]*")
    return _normalize_user_text(mention_with_padding.sub(" ", content))


def _normalize_user_text(content: str) -> str:
    return _WHITESPACE_EXCEPT_NEWLINE.sub(" ", content.strip())


def _reply_context(message: discord.Message) -> _ReplyContext | None:
    reference = getattr(message, "reference", None)
    resolved = getattr(reference, "resolved", None)
    author = getattr(resolved, "author", None)
    author_id = getattr(author, "id", None)
    content = getattr(resolved, "content", None)
    if not isinstance(author_id, int) or not isinstance(content, str):
        return None
    return _ReplyContext(author_id=author_id, content=content)


def policy_channel_id(channel: discord.abc.MessageableChannel) -> int:
    parent = getattr(channel, "parent", None)
    parent_id = getattr(parent, "id", None)
    return parent_id if isinstance(parent_id, int) else channel.id


def escape_block_tags(text: str) -> str:
    """Keep text from opening or closing a block that the prompt gives a meaning."""
    return _TAG_LOOKALIKE.sub(r"&lt;\1", text)


def _format_text(user_text: str, reply: _ReplyContext | None) -> str:
    # Escape look-alike delimiters in user text too so it cannot forge a quote block.
    safe_user_text = escape_block_tags(user_text)
    if reply is None:
        return safe_user_text

    # Escape before truncating so escaping cannot push the quote over QUOTE_LIMIT
    # and taking a prefix can never introduce a new delimiter match.
    safe_quote = escape_block_tags(reply.content)
    if len(safe_quote) > QUOTE_LIMIT:
        cutoff = QUOTE_LIMIT - len(QUOTE_TRUNCATED_MARKER)
        safe_quote = f"{safe_quote[:cutoff]}{QUOTE_TRUNCATED_MARKER}"

    return (
        f'<{_QUOTE_TAG} author_id="{reply.author_id}">\n'
        f"{safe_quote}\n"
        f"</{_QUOTE_TAG}>\n\n"
        f"{safe_user_text}"
    )
