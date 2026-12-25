"""Test stand-in for the plugin process in `docker/test-image.sh`.

The image test cannot log in to Discord, so it mounts this file over `/opt/omh/discord_bot.py`.
It runs the image's real `omh_discord` MCP server (with the image's config, `SpoolClient` and
`Bindings`) on `SCRIBE_HOST:SCRIBE_PORT` and exits cleanly on SIGTERM, so `entrypoint.py`'s
two-process startup, weftline core in the same container and the loopback `/mcp` server can be
exercised without a Discord connection.
"""

from __future__ import annotations

import asyncio
import signal
import sys

from omh_discord.bindings import Bindings
from omh_discord.config import load_settings
from omh_discord.mcp_server import create_uvicorn_server
from omh_discord.scribe_ops import SpoolClient


async def main() -> int:
    settings = load_settings()
    spool = SpoolClient(settings.spool_url, settings.spool_token, settings.spool_root)
    bindings = Bindings.in_dir(settings.state_dir)
    server = create_uvicorn_server(
        spool,
        bindings,
        host=settings.scribe_host,
        port=settings.scribe_port,
        token=settings.scribe_token,
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    serving = asyncio.create_task(server.serve())
    await stop.wait()
    server.should_exit = True
    await serving
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
