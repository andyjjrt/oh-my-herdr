"""The Discord front end of the merged Bridge v2 plugin (Discord + scribe).

Mentions and replies in a bound channel become runs of the `discord` agent. Channels are bound
1:1 to omh projects via `/settings` (stored in `bindings.json`). Draft cards, button presses,
`/plan`, and `/settings` call `scribe_ops` directly (no HTTP/MCP hop) and dispatch proactive
notifications via the persistent `SideRunQueue`.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator, Coroutine
from pathlib import Path
from typing import Any, Final

import discord

from omh_discord import cards as C
from omh_discord import scribe_ops
from omh_discord.answers import Answer, Answers
from omh_discord.bindings import BindingConflictError, Bindings
from omh_discord.config import Settings
from omh_discord.message import (
    ParsedMessage,
    parse_message,
    session_name,
)
from omh_discord.pending import PendingRun, PendingStore
from omh_discord.render import (
    DISCORD_ERRORS,
    FAILED_REPLY,
    RenderRejected,
    error_label,
    render,
)
from omh_discord.runs import (
    AlreadyHandled,
    Busy,
    RunHandle,
    RunRequest,
    Unavailable,
    WeftlineRuns,
)
from omh_discord.scribe_ops import ScribeError, SpoolClient, is_valid_id
from omh_discord.side_runs import SideRunItem, SideRunQueue, StartOutcome, run_sync_loop
from omh_discord.spool_watch import SpoolWatcher

logger = logging.getLogger(__name__)

BUSY_REPLY: Final = "Still answering your previous message. Please wait a moment."
RESET_REPLY: Final = "Started a new conversation. I no longer remember our earlier messages here."
RESET_WORDS: Final = frozenset(
    {"reset", "new chat", "重置", "重設", "重置對話", "重設對話", "清除對話", "清空對話", "新對話"}
)
UNAVAILABLE_REPLY: Final = "Not available right now. Please try again later."
NOT_ALLOWED_REPLY: Final = (
    "Only listed members can use /plan, /settings, and these buttons in a server channel."
)
UNBOUND_CHANNEL_REPLY: Final = (
    "This channel is not bound to an active project yet. Use `/settings project:<name>` first."
)
STALE_REPLY: Final = "This button is no longer active: the draft changed or was already decided."
PLAN_BUTTON_GONE_REPLY: Final = "This button is gone: use /plan."
PLAN_BUSY_REPLY: Final = "Another /plan is still running in this project. Try again in a moment."
_PLAN_LOCK_WAIT: Final = 120.0
_MAX_PLAN_IDS: Final = 10
_MAX_DISCORD_CONTENT: Final = 2000


class _ChannelGone(Exception):
    pass


class _ChannelUnavailable(Exception):
    pass


def _thread_parent_id(channel: Any) -> int | None:
    """Return parent channel ID only when `channel` is a Discord Thread (D7)."""
    if isinstance(channel, discord.Thread):
        return channel.parent_id
    # Support test doubles that emulate a thread via `is_thread` or `parent` without category.
    if getattr(channel, "is_thread", False):
        parent_id = getattr(channel, "parent_id", None)
        if isinstance(parent_id, int):
            return parent_id
        parent = getattr(channel, "parent", None)
        return getattr(parent, "id", None)
    return None


def _binding_channel_id(channel: Any) -> int:
    """Resolve a thread to its parent channel ID; leave regular channels as-is."""
    parent_id = _thread_parent_id(channel)
    return parent_id if parent_id is not None else int(channel.id)


def project_for(
    settings: Settings, bindings: Bindings, parsed: ParsedMessage, channel: Any = None
) -> str | None:
    """The active project for a listed member in a bound channel (or a thread of one)."""
    if parsed.user_id not in settings.allowed_users:
        return None
    parent_id = _thread_parent_id(channel) if channel is not None else parsed.policy_channel_id
    return bindings.project_of(parsed.channel_id, parent_id)


def changes_prompt(card: C.Card, user_id: int) -> str:
    return (
        f"[omh button] <@{user_id}> pressed **Request changes** on the draft of run `{card.run}` "
        f"(project `{card.project}`, digest `{card.digest}`). Ask what they want changed, then file "
        "it with run_revise once they have said it."
    )


def approval_notice_prompt(card: C.Card, user_id: int) -> str:
    return (
        f"[omh bridge] <@{user_id}> approved run `{card.run}` (project `{card.project}`). "
        f"Tell the channel concisely: run `{card.run}` 已核准，進度請到 CLI 查看。"
    )


def format_plan_reply(result: scribe_ops.PlanSubmitted) -> str:
    """Format a PlanSubmitted dataclass for a channel message under Discord's 2000-char limit."""
    tail = " A card with the draft will appear here when it is ready."
    count = len(result.requests)
    shown = result.requests[:_MAX_PLAN_IDS]
    more = max(0, count - len(shown))
    ids_text = ", ".join(f"`{r}`" for r in shown)
    if more:
        ids_text += f", … and {more} more"
    prefix = f"📦 Submitted plan `{result.submission_id}` with {count} request(s): "
    suffix = f".{tail}"
    budget = _MAX_DISCORD_CONTENT - len(prefix) - len(suffix)
    if len(ids_text) > budget:
        ids_text = ids_text[: max(0, budget - 1)].rstrip(", ") + "…"
    return f"{prefix}{ids_text}{suffix}"


class OmhBot(discord.Client):
    def __init__(
        self,
        settings: Settings,
        *,
        spool: SpoolClient | None = None,
        bindings: Bindings | None = None,
        edit_interval: float = 1.0,
        typing_interval: float = 8.0,
        recovery_retry_delay: float = 1.0,
        recovery_max_attempts: int = 3,
        sync_idle_interval: float = 5.0,
    ) -> None:
        intents = discord.Intents.none()
        intents.guilds = True
        intents.guild_messages = True
        intents.message_content = True
        super().__init__(intents=intents, allowed_mentions=discord.AllowedMentions.none())
        self.settings = settings
        settings.state_dir.mkdir(parents=True, exist_ok=True)

        self.spool = spool or SpoolClient(
            settings.spool_url, settings.spool_token, settings.spool_root
        )
        self.bindings = bindings or Bindings.in_dir(settings.state_dir)

        pending = PendingStore(settings.state_dir / "pending-runs.json")
        self._answers = Answers(pending)

        self.cards = C.CardStore(settings.state_dir / "cards.json")
        self.cards.load()

        self.side_runs = SideRunQueue.in_dir(settings.state_dir)
        self.side_runs.load()

        self._sync_wake = asyncio.Event()
        self._sync_idle_interval = sync_idle_interval
        self._sync_task: asyncio.Task[None] | None = None

        self.watcher = SpoolWatcher(
            self.spool,
            self.bindings,
            self.cards,
            self.side_runs,
            settings.state_dir,
            resolve_guild=self._guild_id_of,
            on_change=self.wake_sync,
        )
        self.watcher.load_state()

        self.runs = WeftlineRuns(
            settings.weftline_url,
            settings.plugin_token,
            settings.agent,
            pending,
            on_recovered=self._on_recovered,
            on_fatal=self._on_fatal,
        )
        self._edit_interval = edit_interval
        self._typing_interval = typing_interval
        self._recovery_retry_delay = recovery_retry_delay
        self._recovery_max_attempts = max(1, recovery_max_attempts)
        self._tasks: set[asyncio.Task[None]] = set()
        self._closing = False
        self.fatal: Exception | None = None
        self._plan_locks: dict[str, asyncio.Lock] = {}
        self._card_locks: dict[str, asyncio.Lock] = {}
        self._synced_guilds: set[int] = set()
        self.tree = discord.app_commands.CommandTree(self)

        @self.tree.command(
            name="plan",
            description="Plan every unplanned request in this project",
        )
        async def plan(interaction: discord.Interaction) -> None:
            await self._plan_command(interaction)

        @self.tree.command(
            name="settings",
            description="Bind this channel to an omh project, or clear the binding",
        )
        @discord.app_commands.describe(
            project="Project name to bind to this channel",
            clear="Unbind this channel from its current project",
            force="Move the project here if it is already bound to another channel",
        )
        async def settings_cmd(
            interaction: discord.Interaction,
            project: str | None = None,
            clear: bool = False,
            force: bool = False,
        ) -> None:
            await self._settings_command(interaction, project=project, clear=clear, force=force)

    def _guild_id_of(self, channel_id: int) -> int:
        ch = self.get_channel(channel_id)
        guild = getattr(ch, "guild", None)
        gid = getattr(guild, "id", None)
        return int(gid) if isinstance(gid, int) else 0

    def _card_lock(self, cid: str) -> asyncio.Lock:
        return self._card_locks.setdefault(cid, asyncio.Lock())

    def wake_sync(self) -> None:
        self._sync_wake.set()

    async def setup_hook(self) -> None:
        await self.runs.start()
        self.watcher.start()
        if self._sync_task is None:
            self._sync_task = asyncio.create_task(
                run_sync_loop(
                    self.sync_once,
                    self._sync_wake,
                    idle_interval=self._sync_idle_interval,
                )
            )

    async def on_ready(self) -> None:
        active = sorted(self.bindings.active_projects())
        logger.info(
            "Connected to Discord as %s; %d member(s); active projects: %s",
            self.user,
            len(self.settings.allowed_users),
            ", ".join(active) if active else "(none; use /settings)",
        )
        await self._sync_commands()

    async def on_guild_join(self, guild: discord.Guild) -> None:
        """Sync slash commands when the bot joins a new guild (D6)."""
        await self._sync_guild(guild)

    async def _sync_commands(self) -> None:
        for guild in self.guilds:
            await self._sync_guild(guild)

    async def _sync_guild(self, guild: Any) -> None:
        if guild.id in self._synced_guilds:
            return
        try:
            self.tree.copy_global_to(guild=guild)
            await self.tree.sync(guild=guild)
            self._synced_guilds.add(guild.id)
        except (discord.DiscordException, *DISCORD_ERRORS) as exc:
            logger.warning(
                "Could not sync slash commands for guild %s (%s): %s",
                guild.id,
                getattr(guild, "name", "?"),
                error_label(exc),
            )

    def _on_fatal(self, exc: Exception) -> None:
        self.fatal = exc
        asyncio.get_running_loop().create_task(self.close())

    async def close(self) -> None:
        if not self._closing:
            self._closing = True
            if self._sync_task is not None:
                self._sync_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await self._sync_task
                self._sync_task = None
            await self.watcher.aclose()
            tasks = list(self._tasks)
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self._tasks.clear()
            await self.runs.aclose()
        await super().close()

    # --- card & side-run sync ------------------------------------------------------------------

    async def sync_once(self) -> None:
        """Post/edit dirty draft cards, then start any due side runs (B1, B10)."""
        await self._sync_cards()
        await self.side_runs.process_due(self._start_side_run, cards=self.cards)

    async def _sync_cards(self) -> None:
        for card in list(self.cards.cards.values()):
            if not card.dirty:
                continue
            try:
                channel = await self._resolve_channel(card.channel_id)
            except _ChannelGone:
                card.dirty = False
                self.cards.save()
                continue
            except _ChannelUnavailable:
                continue

            view = C.card_view(card)
            try:
                if card.message_id is None:
                    files = [C.draft_file(card)] if card.draft else []
                    sent = await channel.send(
                        view=view,
                        files=files,
                        allowed_mentions=discord.AllowedMentions.none(),
                    )
                    card.message_id = int(sent.id)
                else:
                    attachments = [C.draft_file(card)] if card.draft else []
                    await channel.get_partial_message(card.message_id).edit(
                        view=view,
                        attachments=attachments,
                        allowed_mentions=discord.AllowedMentions.none(),
                    )
            except DISCORD_ERRORS as exc:
                logger.warning(
                    "Could not sync card %s: %s", card.id, error_label(exc)
                )
                continue
            card.dirty = False
            self.cards.save()

    async def _start_side_run(self, item: SideRunItem, retried: bool) -> StartOutcome:
        """Attempt to start one queued side run on weftline."""
        if self._closing:
            return "retry"
        try:
            channel = await self._resolve_channel(item.channel_id)
        except _ChannelGone:
            return "terminal"
        except _ChannelUnavailable:
            return "retry"

        guild_id = item.guild_id or self._guild_id_of(item.channel_id)
        reply_to = item.reply_to
        ctx_msg_id = str(reply_to if reply_to is not None else item.pending_id)
        request = RunRequest(
            message_id=item.pending_id,
            request_id=item.request_id,
            channel_id=item.channel_id,
            session=session_name(guild_id, item.channel_id, item.user_id),
            text=item.prompt,
            context={
                "user_id": str(item.user_id),
                "guild_id": str(guild_id),
                "channel_id": str(item.channel_id),
                "message_id": ctx_msg_id,
                "project": item.project,
            },
            metadata={"channel_id": str(item.channel_id), "message_id": ctx_msg_id},
            when_busy="queue",
            retried=retried,
        )
        try:
            handle = await self.runs.run(request)
        except AlreadyHandled:
            return "started"
        except Busy:
            return "retry"
        except Unavailable as exc:
            if exc.code in ("conflict", "invalid"):
                logger.warning(
                    "Terminal weftline error %r for side run %s (%s)",
                    exc.code,
                    item.id,
                    item.kind,
                )
                return "terminal"
            return "retry"
        except Exception:
            logger.exception("Unexpected error starting side run %s (%s)", item.id, item.kind)
            return "retry"

        answer = self._answers.open(channel, item.pending_id, reply_to=reply_to)
        self._track(self._render_side_run(answer, handle))
        return "started"

    async def _render_side_run(self, answer: Answer, handle: RunHandle) -> None:
        async with self._typing(answer):
            await self._render_and_finish(answer, handle)

    # --- tracked tasks -------------------------------------------------------------------------

    async def _run_tracked(self, coro: Coroutine[Any, Any, None]) -> None:
        task = self._track(coro)
        if task is None:
            return
        try:
            await task
        except asyncio.CancelledError:
            if not self._closing:
                raise

    def _track(self, coro: Coroutine[Any, Any, None]) -> asyncio.Task[None] | None:
        if self._closing:
            coro.close()
            return None
        task = asyncio.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    # --- messages ------------------------------------------------------------------------------

    async def on_message(self, message: discord.Message) -> None:
        if self._closing:
            return
        await self._run_tracked(self._handle_message(message))

    async def _handle_message(self, message: discord.Message) -> None:
        bot_user = self.user
        if bot_user is None:
            return
        parsed = parse_message(message, bot_user.id)
        if (
            parsed is None
            or (project := project_for(self.settings, self.bindings, parsed, message.channel))
            is None
        ):
            return

        answer = self._answers.open(message.channel, parsed.message_id)
        if parsed.text.casefold().strip(" .!?。！？") in RESET_WORDS:
            await self._say(answer, await self._reset(parsed.session))
            return

        request = RunRequest(
            message_id=parsed.message_id,
            channel_id=parsed.channel_id,
            session=parsed.session,
            text=parsed.text,
            context={**parsed.context, "project": project},
            metadata=parsed.metadata,
        )
        if not await self._type(message.channel):
            return
        async with self._typing(answer):
            handle = await self._start_run(request, answer)
            if handle is not None:
                await self._render_and_finish(answer, handle)

    async def _start_run(self, request: RunRequest, answer: Answer) -> RunHandle | None:
        try:
            return await self.runs.run(request)
        except Busy:
            await self._say(answer, BUSY_REPLY)
        except AlreadyHandled:
            pass
        except Unavailable:
            logger.warning("Weftline unavailable for message_id=%s", request.message_id)
            await self._say(answer, UNAVAILABLE_REPLY)
        except Exception:
            logger.exception("Unexpected error starting run for message_id=%s", request.message_id)
            await self._say(answer, UNAVAILABLE_REPLY)
        return None

    async def _reset(self, session: str) -> str:
        try:
            await self.runs.reset_session(session)
        except Busy:
            return BUSY_REPLY
        except Unavailable:
            return UNAVAILABLE_REPLY
        except Exception:
            logger.exception("Unexpected error resetting a conversation")
            return UNAVAILABLE_REPLY
        return RESET_REPLY

    async def _type(self, channel: Any) -> bool:
        try:
            await channel.typing()
        except discord.Forbidden as exc:
            logger.warning("May not write in channel_id=%s: %s", channel.id, error_label(exc))
            return False
        except DISCORD_ERRORS as exc:
            logger.debug("Typing indicator failed: %s", error_label(exc))
        return True

    @contextlib.asynccontextmanager
    async def _typing(self, answer: Answer) -> AsyncIterator[None]:
        async def keep_typing() -> None:
            while True:
                await asyncio.sleep(self._typing_interval)
                if await answer.exists() or not await self._type(answer.channel):
                    return

        task = asyncio.create_task(keep_typing())
        try:
            yield
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    # --- recovery after a restart --------------------------------------------------------------

    async def _on_recovered(self, record: PendingRun, handle: RunHandle) -> None:
        if self._closing:
            return
        await self._run_tracked(self._handle_recovered(record, handle))

    async def _handle_recovered(self, record: PendingRun, handle: RunHandle) -> None:
        await self.wait_until_ready()
        try:
            channel = await self._resolve_channel(record.channel_id)
        except _ChannelGone:
            await handle.cancel()
            await handle.finish()
            return
        except _ChannelUnavailable:
            await handle.finish()
            return
        if not hasattr(channel, "get_partial_message"):
            await handle.cancel()
            await handle.finish()
            return
        answer = self._answers.open(channel, record.message_id)
        if record.preview_id is None:
            await self._type(channel)
        async with self._typing(answer):
            await self._render_and_finish(answer, handle)

    async def _resolve_channel(self, channel_id: int) -> Any:
        channel = self.get_channel(channel_id)
        if channel is not None:
            return channel
        for attempt in range(self._recovery_max_attempts):
            try:
                return await self.fetch_channel(channel_id)
            except (discord.NotFound, discord.Forbidden) as exc:
                logger.warning(
                    "Channel %s is gone or forbidden (status=%s)", channel_id, exc.status
                )
                raise _ChannelGone from exc
            except DISCORD_ERRORS as exc:
                if attempt + 1 < self._recovery_max_attempts:
                    if self._recovery_retry_delay > 0:
                        await asyncio.sleep(self._recovery_retry_delay)
                    continue
                raise _ChannelUnavailable from exc
        raise _ChannelUnavailable

    async def _render_and_finish(self, answer: Answer, handle: RunHandle) -> None:
        try:
            await render(answer, handle, edit_interval=self._edit_interval)
        except RenderRejected:
            await handle.cancel()
            await handle.finish()
        except asyncio.CancelledError:
            if self._closing:
                raise
            await handle.cancel()
            await handle.finish()
            raise
        except Exception:
            logger.exception("Unexpected error rendering run %s", handle.run_id)
            await self._say(answer, FAILED_REPLY)
            await handle.cancel()
            await handle.finish()
        else:
            await handle.finish()

    # --- slash commands ------------------------------------------------------------------------

    async def _plan_command(self, interaction: discord.Interaction) -> None:
        if self._closing:
            return
        await self._run_tracked(self._handle_plan(interaction))

    async def _handle_plan(self, interaction: discord.Interaction) -> None:
        channel = interaction.channel
        user_id = interaction.user.id
        if (
            channel is None
            or interaction.guild_id is None
            or user_id not in self.settings.allowed_users
        ):
            await _tell(interaction, NOT_ALLOWED_REPLY)
            return
        project = self.bindings.project_of(channel.id, _thread_parent_id(channel))
        if project is None:
            await _tell(interaction, UNBOUND_CHANNEL_REPLY)
            return

        session = (
            f"{self.settings.plugin}/{session_name(interaction.guild_id, channel.id, user_id)}"
        )
        try:
            await interaction.response.defer(ephemeral=True, thinking=True)
        except DISCORD_ERRORS as exc:
            logger.warning("Could not defer /plan interaction: %s", error_label(exc))
            return

        lock = self._plan_locks.setdefault(project, asyncio.Lock())
        try:
            await asyncio.wait_for(lock.acquire(), timeout=_PLAN_LOCK_WAIT)
        except TimeoutError:
            await _follow_up(interaction, PLAN_BUSY_REPLY)
            return
        try:
            result = await scribe_ops.plan_submit(self.spool, project, session)
        except ScribeError as exc:
            await _follow_up(interaction, str(exc)[:_MAX_DISCORD_CONTENT])
            return
        finally:
            lock.release()

        self.watcher.remember_plan_invoker(project, user_id, result.submission_id)
        reply = format_plan_reply(result)
        try:
            await channel.send(reply, allowed_mentions=discord.AllowedMentions.none())
        except DISCORD_ERRORS as exc:
            logger.warning("Could not post /plan reply: %s", error_label(exc))
            await _follow_up(interaction, reply)
            return
        try:
            await interaction.delete_original_response()
        except DISCORD_ERRORS as exc:
            logger.warning("Could not remove /plan placeholder: %s", error_label(exc))

    async def _settings_command(
        self,
        interaction: discord.Interaction,
        *,
        project: str | None = None,
        clear: bool = False,
        force: bool = False,
    ) -> None:
        if self._closing:
            return
        await self._run_tracked(
            self._handle_settings(interaction, project=project, clear=clear, force=force)
        )

    async def _handle_settings(
        self,
        interaction: discord.Interaction,
        *,
        project: str | None = None,
        clear: bool = False,
        force: bool = False,
    ) -> None:
        channel = interaction.channel
        user_id = interaction.user.id
        if (
            channel is None
            or interaction.guild_id is None
            or user_id not in self.settings.allowed_users
        ):
            await _tell(interaction, NOT_ALLOWED_REPLY)
            return

        target_channel_id = _binding_channel_id(channel)

        if clear and project is None:
            removed = self.bindings.clear(target_channel_id)
            if removed is None:
                await _tell(interaction, "This channel is not bound to any project.")
                return
            self.side_runs.cancel_for_project(removed.project)
            await _tell(
                interaction,
                f"Cleared binding for project `{removed.project}` in this channel.",
            )
            return

        if project is None:
            cur = self.bindings.get_by_channel(target_channel_id)
            if cur is None:
                await _tell(
                    interaction,
                    "This channel is not bound to any project. Use `/settings project:<name>` to bind one.",
                )
            else:
                await _tell(
                    interaction,
                    f"This channel is bound to project `{cur.project}` (state: `{cur.state}`).",
                )
            return

        if not is_valid_id(project):
            await _tell(
                interaction,
                f"Invalid project name `{project}`: use 1–80 characters from `[A-Za-z0-9._-]`.",
            )
            return

        existing = self.bindings.get_by_project(project)
        if existing is not None and existing.channel_id != target_channel_id and not force:
            await _tell(
                interaction,
                f"Project `{project}` is already bound to <#{existing.channel_id}>. "
                "Run `/settings clear` there first, or pass `force:true` to move it here.",
            )
            return

        try:
            await interaction.response.defer(ephemeral=True, thinking=True)
        except DISCORD_ERRORS as exc:
            logger.warning("Could not defer /settings interaction: %s", error_label(exc))
            return

        session = (
            f"{self.settings.plugin}/{session_name(interaction.guild_id, target_channel_id, user_id)}"
        )
        try:
            reg = await scribe_ops.project_register(self.spool, project, session)
        except ScribeError as exc:
            await _follow_up(interaction, f"Could not register `{project}`: {exc}")
            return

        prev = self.bindings.get_by_channel(target_channel_id)
        if prev is not None and prev.project != project:
            self.side_runs.cancel_for_project(prev.project)
        if existing is not None and existing.channel_id != target_channel_id:
            # force move: drop what was still queued for the project's old channel.
            self.side_runs.cancel_for_project(project, keep_channel=target_channel_id)

        try:
            bind_state = "ok" if reg.state == "ok" else "pending"
            self.bindings.bind(
                target_channel_id, project, user_id, force=force, state=bind_state
            )
        except BindingConflictError as exc:
            await _follow_up(interaction, str(exc))
            return

        if reg.state == "ok":
            repo_name = Path(reg.repo).name if reg.repo else project
            await _follow_up(
                interaction,
                f"✅ Bound this channel to project `{project}` (repo `{repo_name}`).",
            )
        else:
            await _follow_up(
                interaction,
                f"⏳ Submitted binding for project `{project}`; waiting for the bridge to validate it…",
            )

    # --- buttons -------------------------------------------------------------------------------

    async def on_interaction(self, interaction: discord.Interaction) -> None:
        if self._closing or interaction.type is not discord.InteractionType.component:
            return
        data = interaction.data or {}
        parsed = C.parse_custom_id(str(data.get("custom_id", "")))
        if parsed is None:
            return
        await self._run_tracked(self._handle_button(interaction, *parsed))

    async def _handle_button(self, interaction: discord.Interaction, kind: str, key: str) -> None:
        channel = interaction.channel
        user_id = interaction.user.id
        if (
            channel is None
            or interaction.guild_id is None
            or user_id not in self.settings.allowed_users
        ):
            await _tell(interaction, NOT_ALLOWED_REPLY)
            return
        project = self.bindings.project_of(channel.id, _thread_parent_id(channel))
        if project is None:
            await _tell(interaction, NOT_ALLOWED_REPLY)
            return
        if kind == C.PLAN:
            await _tell(interaction, PLAN_BUTTON_GONE_REPLY)
            return

        entry = self.cards.buttons.get(key)
        if entry is None or entry.get("kind") != kind:
            await _tell(interaction, STALE_REPLY)
            return
        card = self.cards.card_of(key)
        if card is None or card.project != project:
            await _tell(interaction, STALE_REPLY)
            return

        session = (
            f"{self.settings.plugin}/{session_name(interaction.guild_id, channel.id, user_id)}"
        )

        if kind == C.APPROVE:
            await self._press_approve(interaction, key, card, session)
        elif kind == C.CHANGES:
            await self._press_changes(interaction, key, card)
        elif kind == C.CANCEL:
            await self._press_cancel(interaction, card)
        elif kind == C.CANCEL_CONFIRM:
            await self._press_cancel_confirm(interaction, key, card, session)

    async def _press_approve(
        self, interaction: discord.Interaction, key: str, card: C.Card, session: str
    ) -> None:
        """Approve a draft: defer first (C1), call scribe_ops directly, enqueue notice (S16)."""
        async with self._card_lock(card.id):
            entry = self.cards.buttons.get(key)
            if entry is None or entry.get("digest") != card.digest or not card.can_decide():
                card.dirty = True
                self.wake_sync()
                await _tell(interaction, STALE_REPLY)
                return

            digest = card.digest
            assert digest is not None
            try:
                await interaction.response.defer(ephemeral=True, thinking=True)
            except DISCORD_ERRORS as exc:
                logger.warning("Could not defer approve interaction: %s", error_label(exc))
                return

            try:
                await scribe_ops.run_approve(
                    self.spool, card.project, card.run, digest, session
                )
            except ScribeError as exc:
                await _follow_up(interaction, f"Could not approve: {exc}")
                return

            card.state = "approved"
            card.approved_by = interaction.user.id
            card.approved_digest = digest
            card.dirty = True
            self.cards.save()

            # S16: enqueue a new side run telling the channel to check CLI for progress.
            self.side_runs.enqueue(
                kind="approval_notice",
                project=card.project,
                guild_id=card.guild_id or (interaction.guild_id or 0),
                channel_id=card.channel_id,
                user_id=interaction.user.id,
                prompt=approval_notice_prompt(card, interaction.user.id),
                card_id=card.id,
                reply_to=card.message_id,
            )
            self.wake_sync()
            await _follow_up(
                interaction,
                f"✅ 已送出 run `{card.run}` 的核准請求（digest `{digest}`）。",
            )

    async def _press_changes(
        self, interaction: discord.Interaction, key: str, card: C.Card
    ) -> None:
        """Request changes: defer first, then enqueue via persistent SideRunQueue (C2)."""
        async with self._card_lock(card.id):
            entry = self.cards.buttons.get(key)
            if entry is None or entry.get("digest") != card.digest or not card.can_decide():
                card.dirty = True
                self.wake_sync()
                await _tell(interaction, STALE_REPLY)
                return

            try:
                await interaction.response.defer(ephemeral=True)
            except DISCORD_ERRORS as exc:
                logger.warning("Could not defer changes interaction: %s", error_label(exc))
                return

            self.side_runs.enqueue(
                kind="request_changes",
                project=card.project,
                guild_id=card.guild_id or (interaction.guild_id or 0),
                channel_id=card.channel_id,
                user_id=interaction.user.id,
                prompt=changes_prompt(card, interaction.user.id),
                card_id=card.id,
                reply_to=card.message_id,
            )
            self.wake_sync()
            await _follow_up(interaction, "✏️ 已排隊，稍後自動接續詢問修改內容。")

    async def _press_cancel(self, interaction: discord.Interaction, card: C.Card) -> None:
        async with self._card_lock(card.id):
            if not card.can_cancel():
                await _tell(interaction, STALE_REPLY)
                return
            confirm_key = self.cards.new_cancel_confirm_key(card)
            self.cards.save()
            try:
                await interaction.response.send_message(
                    f"Cancel draft `{card.run}`? Its requests will return to unplanned.",
                    view=C.confirm_cancel_view(confirm_key),
                    ephemeral=True,
                )
            except DISCORD_ERRORS as exc:
                logger.warning("Could not send cancel confirm prompt: %s", error_label(exc))
                self.cards.pop_key(confirm_key)

    async def _press_cancel_confirm(
        self, interaction: discord.Interaction, key: str, card: C.Card, session: str
    ) -> None:
        """Confirm cancel: edit_message first (C1), validate digest/expiry (C3), then file cancel."""
        async with self._card_lock(card.id):
            entry = self.cards.buttons.get(key)
            if (
                entry is None
                or not self.cards.is_confirm_valid(entry, card)
                or not card.can_cancel()
            ):
                self.cards.pop_key(key)
                with contextlib.suppress(*DISCORD_ERRORS):
                    await interaction.response.edit_message(content=STALE_REPLY, view=None)
                return

            try:
                await interaction.response.edit_message(
                    content=f"Cancelling draft `{card.run}`…", view=None
                )
            except DISCORD_ERRORS as exc:
                logger.warning("Could not edit cancel confirm interaction: %s", error_label(exc))
                return

            self.cards.pop_key(key)
            try:
                await scribe_ops.run_cancel(self.spool, card.project, card.run, session)
            except ScribeError as exc:
                with contextlib.suppress(*DISCORD_ERRORS):
                    await interaction.edit_original_response(content=f"Could not cancel: {exc}")
                return

            card.state = "cancelled"
            card.cancelled_by = interaction.user.id
            card.dirty = True
            self.cards.save()
            self.wake_sync()
            with contextlib.suppress(*DISCORD_ERRORS):
                await interaction.edit_original_response(
                    content=f"🛑 已取消草稿 `{card.run}`。"
                )

    async def _say(self, answer: Answer, content: str) -> None:
        try:
            await answer.edit(content=content, allowed_mentions=discord.AllowedMentions.none())
        except DISCORD_ERRORS as exc:
            logger.warning("Failed to send a reply: %s", error_label(exc))


async def _tell(interaction: discord.Interaction, text: str) -> None:
    with contextlib.suppress(*DISCORD_ERRORS):
        await interaction.response.send_message(text, ephemeral=True)


async def _follow_up(
    interaction: discord.Interaction, text: str, *, ephemeral: bool = True
) -> None:
    try:
        await interaction.followup.send(text, ephemeral=ephemeral)
    except DISCORD_ERRORS as exc:
        logger.warning("Could not send a follow-up: %s", error_label(exc))
