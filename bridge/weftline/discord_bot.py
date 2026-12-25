#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# dependencies = ["discord.py>=2.7,<3", "anyio>=4.10", "weftline-plugin", "httpx", "pyyaml", "mcp>=1.30,<2", "uvicorn>=0.31,<1"]
#
# [tool.uv.sources]
# weftline-plugin = { path = "../../../weftline/plugins/client", editable = true }
# ///
"""Merged Discord + scribe front-end plugin: `uv run weftline/discord_bot.py`.

Environment:
  DISCORD_BOT_TOKEN, DISCORD_ALLOWED_USERS, DISCORD_PLUGIN_TOKEN, SPOOL_WEFTLINE_TOKEN;
  optional WEFTLINE_URL, SPOOL_URL, SPOOL_ROOT, SCRIBE_HOST, SCRIBE_PORT, SCRIBE_TOKEN,
  DISCORD_PLUGIN, DISCORD_AGENT, DISCORD_STATE_DIR.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from omh_discord.__main__ import main

if __name__ == "__main__":
    sys.exit(main())
