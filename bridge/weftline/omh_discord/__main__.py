"""Run the merged Discord + scribe plugin: `python -m omh_discord` (or `uv run weftline/discord_bot.py`)."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import signal
import sys

from omh_discord.bindings import Bindings
from omh_discord.config import ConfigError, load_settings
from omh_discord.mcp_server import create_uvicorn_server
from omh_discord.scribe_ops import SpoolClient


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="discord: %(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )
    logging.getLogger("discord").setLevel(logging.WARNING)
    logging.getLogger("discord.client").addFilter(
        lambda record: "voice will NOT be supported" not in record.getMessage()
    )
    try:
        settings = load_settings()
    except ConfigError as exc:
        print(f"discord: {exc}", file=sys.stderr, flush=True)
        return 2

    import discord

    from omh_discord.bot import OmhBot

    async def run() -> int:
        settings.state_dir.mkdir(parents=True, exist_ok=True)
        spool = SpoolClient(settings.spool_url, settings.spool_token, settings.spool_root)
        bindings = Bindings.in_dir(settings.state_dir)
        mcp_server = create_uvicorn_server(
            spool,
            bindings,
            host=settings.scribe_host,
            port=settings.scribe_port,
            token=settings.scribe_token,
            install_signal_handlers=False,
        )
        bot = OmhBot(settings, spool=spool, bindings=bindings)

        loop = asyncio.get_running_loop()

        def _request_shutdown() -> None:
            mcp_server.should_exit = True
            loop.create_task(bot.close())

        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, _request_shutdown)

        mcp_task = asyncio.create_task(mcp_server.serve())
        try:
            await bot.start(settings.bot_token)
        except discord.LoginFailure:
            print("discord: Discord refused DISCORD_BOT_TOKEN", file=sys.stderr, flush=True)
            return 1
        except discord.PrivilegedIntentsRequired:
            print(
                "discord: turn on the Message Content intent for the bot "
                "(Discord Developer Portal, Bot page)",
                file=sys.stderr,
                flush=True,
            )
            return 1
        finally:
            mcp_server.should_exit = True
            if not bot.is_closed():
                await bot.close()
            with contextlib.suppress(asyncio.CancelledError):
                await mcp_task
        if bot.fatal is not None:
            print(
                f"discord: weftline refused the plugin: {bot.fatal}",
                file=sys.stderr,
                flush=True,
            )
            return 1
        return 0

    try:
        return asyncio.run(run())
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
