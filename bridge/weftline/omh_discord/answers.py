"""The bot's answer to a message: created on first use, then edited.

Ported from andyjjrt/rosetta (rosetta/answers.py) without file attachments. Until there is text to
show, members only see the typing indicator.
"""

from __future__ import annotations

import asyncio
from typing import Any
from weakref import WeakValueDictionary

import discord

from omh_discord.pending import PendingStore


class Answers:
    """Finds or creates the one message that answers a member's message."""

    def __init__(self, store: PendingStore | None = None) -> None:
        # Remembers the answer of each active run, also across a restart.
        self._store = store
        self._locks: WeakValueDictionary[int, asyncio.Lock] = WeakValueDictionary()

    def open(self, channel: Any, message_id: int, *, reply_to: int | None = None) -> Answer:
        """The answer to `message_id`, replying to `reply_to` (default: that message)."""
        return Answer(self, channel, message_id, reply_to=reply_to)

    def lock(self, message_id: int) -> asyncio.Lock:
        return self._locks.setdefault(message_id, asyncio.Lock())

    async def find(self, message_id: int) -> int | None:
        return None if self._store is None else await self._store.preview_id(message_id)

    async def remember(self, message_id: int, answer_id: int) -> None:
        if self._store is not None:
            await self._store.set_preview_id(message_id, answer_id)


class Answer:
    """The answer to one message. The first edit creates it."""

    def __init__(
        self, answers: Answers, channel: Any, message_id: int, *, reply_to: int | None = None
    ) -> None:
        self._answers = answers
        self._message_id = message_id
        self._reply_to = message_id if reply_to is None else reply_to
        self._id: int | None = None
        self.channel = channel

    async def message_id(self) -> int | None:
        """The answer message's ID, once there is one."""
        if self._id is None:
            self._id = await self._answers.find(self._message_id)
        return self._id

    async def exists(self) -> bool:
        return (
            self._id is not None
            or await self._answers.find(self._message_id) is not None
        )

    async def edit(
        self, *, content: str, allowed_mentions: discord.AllowedMentions
    ) -> None:
        if self._id is None:
            async with self._answers.lock(self._message_id):
                self._id = await self._answers.find(self._message_id)
                if self._id is None:
                    # The nonce keeps a retry after an unclear failure from
                    # posting a second answer.
                    sent = await reply(
                        self.channel,
                        self._reply_to,
                        content=content,
                        nonce=self._message_id,
                    )
                    self._id = sent.id
                    await self._answers.remember(self._message_id, sent.id)
                    return
        await self.channel.get_partial_message(self._id).edit(
            content=content, allowed_mentions=allowed_mentions
        )


async def reply(channel: Any, message_id: int, **content: Any) -> Any:
    """Reply without pinging anyone, also if the message was deleted."""
    guild = getattr(channel, "guild", None)
    return await channel.send(
        **content,
        reference=discord.MessageReference(
            message_id=message_id,
            channel_id=channel.id,
            guild_id=None if guild is None else guild.id,
            fail_if_not_exists=False,
        ),
        mention_author=False,
        allowed_mentions=discord.AllowedMentions.none(),
    )
