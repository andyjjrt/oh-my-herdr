"""Settings of the merged Discord + scribe front-end plugin, from the environment."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from omh_discord.scribe_ops import is_loopback_host, parse_root


class ConfigError(Exception):
    pass


@dataclass(frozen=True, slots=True)
class Settings:
    bot_token: str
    # Only these members may interact with the bot, /plan, /settings, and card buttons.
    allowed_users: frozenset[int]
    weftline_url: str
    plugin_token: str
    # The plugin's name in weftline.yaml: core names its sessions `<plugin>/<name>`.
    plugin: str
    agent: str
    spool_url: str
    spool_token: str
    spool_root: str
    scribe_host: str
    scribe_port: int
    scribe_token: str | None
    state_dir: Path

    def __repr__(self) -> str:  # never print tokens
        return (
            f"Settings(plugin={self.plugin!r}, agent={self.agent!r}, "
            f"users={len(self.allowed_users)}, "
            f"weftline_url={self.weftline_url!r}, spool_url={self.spool_url!r}, "
            f"spool_root={self.spool_root!r}, "
            f"scribe_host={self.scribe_host!r}, scribe_port={self.scribe_port!r}, "
            f"state_dir={str(self.state_dir)!r})"
        )


def _required(env: Mapping[str, str], name: str) -> str:
    value = env.get(name, "").strip()
    if not value:
        raise ConfigError(f"{name} is required")
    return value


def _ids(env: Mapping[str, str], name: str) -> frozenset[int]:
    raw = env.get(name, "")
    ids: set[int] = set()
    for part in raw.replace(" ", ",").split(","):
        part = part.strip()
        if not part:
            continue
        if not (part.isascii() and part.isdigit()):
            raise ConfigError(f"{name}: {part!r} is not a Discord ID")
        ids.add(int(part))
    if not ids:
        raise ConfigError(
            f"{name} is required: the bot answers only listed members"
        )
    return frozenset(ids)


def _spool_root(env: Mapping[str, str], name: str) -> str:
    raw = env.get(name)
    if raw is None:
        return "omh"
    try:
        return parse_root(raw)
    except ValueError as exc:
        raise ConfigError(f"{name}: {exc}") from exc


def _port(env: Mapping[str, str], name: str, default: int) -> int:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        port = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{name}: {raw!r} is not a valid port number") from exc
    if not (1 <= port <= 65535):
        raise ConfigError(f"{name}: {port} must be between 1 and 65535")
    return port


def load_settings(env: Mapping[str, str] | None = None) -> Settings:
    env = os.environ if env is None else env
    scribe_host = env.get("SCRIBE_HOST", "").strip() or "127.0.0.1"
    scribe_port = _port(env, "SCRIBE_PORT", 8790)
    scribe_token = env.get("SCRIBE_TOKEN", "").strip() or None
    if not scribe_token and not is_loopback_host(scribe_host):
        raise ConfigError(
            f"SCRIBE_TOKEN is required when SCRIBE_HOST ({scribe_host!r}) is not a loopback address"
        )
    return Settings(
        bot_token=_required(env, "DISCORD_BOT_TOKEN"),
        allowed_users=_ids(env, "DISCORD_ALLOWED_USERS"),
        weftline_url=env.get("WEFTLINE_URL", "").strip() or "ws://127.0.0.1:8787/plugin/v1",
        plugin_token=_required(env, "DISCORD_PLUGIN_TOKEN"),
        plugin=env.get("DISCORD_PLUGIN", "").strip() or "discord",
        agent=env.get("DISCORD_AGENT", "").strip() or "discord",
        spool_url=env.get("SPOOL_URL", "").strip() or "http://127.0.0.1:8787",
        spool_token=_required(env, "SPOOL_WEFTLINE_TOKEN"),
        spool_root=_spool_root(env, "SPOOL_ROOT"),
        scribe_host=scribe_host,
        scribe_port=scribe_port,
        scribe_token=scribe_token,
        state_dir=Path(env.get("DISCORD_STATE_DIR", "").strip() or "./.omh-discord"),
    )
