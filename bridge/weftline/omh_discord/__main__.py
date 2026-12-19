"""Run the Discord front end: `python -m omh_discord` (or `uv run weftline/discord_bot.py`)."""

from __future__ import annotations

import asyncio
import logging
import signal
import sys

from omh_discord.config import ConfigError, load_settings


def main() -> int:
    logging.basicConfig(
        level=logging.INFO, format="discord: %(levelname)s %(name)s: %(message)s", stream=sys.stderr
    )
    # discord.py logs every gateway event at INFO.
    logging.getLogger("discord").setLevel(logging.WARNING)
    # The bot never joins voice; discord.py warns about missing voice libraries at every start.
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
        bot = OmhBot(settings)
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, lambda: loop.create_task(bot.close()))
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
            if not bot.is_closed():
                await bot.close()
        if bot.fatal is not None:
            print(f"discord: weftline refused the plugin: {bot.fatal}", file=sys.stderr, flush=True)
            return 1
        return 0

    try:
        return asyncio.run(run())
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
