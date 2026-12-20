"""Settings of the Discord front end, from the environment. Read once, in __main__."""

from __future__ import annotations

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path


class ConfigError(Exception):
    pass


# A project code is a folder under <root>/<code> and also the bridge.yaml project code.
PROJECT_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")


@dataclass(frozen=True, slots=True)
class Settings:
    bot_token: str
    # Only these members, only in the mapped channels (or their threads).
    allowed_users: frozenset[int]
    # Channel ID to project code. One project per channel; a project may have several channels.
    channel_projects: Mapping[int, str]
    weftline_url: str
    plugin_token: str
    # The plugin's name in weftline.yaml: core names its sessions `<plugin>/<name>`.
    plugin: str
    agent: str
    spool_url: str
    spool_token: str
    spool_root: str
    scribe_url: str
    scribe_token: str | None
    state_dir: Path

    @property
    def projects(self) -> tuple[str, ...]:
        return tuple(sorted(set(self.channel_projects.values())))

    def project_of(self, *channel_ids: int) -> str | None:
        """The project of the first mapped channel among these (a thread, then its parent)."""
        for channel_id in channel_ids:
            if (project := self.channel_projects.get(channel_id)) is not None:
                return project
        return None

    def __repr__(self) -> str:  # never print the tokens
        return (
            f"Settings(plugin={self.plugin!r}, agent={self.agent!r}, "
            f"users={len(self.allowed_users)}, projects={self.projects!r}, "
            f"weftline_url={self.weftline_url!r}, spool_url={self.spool_url!r}, "
            f"spool_root={self.spool_root!r}, scribe_url={self.scribe_url!r}, "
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
            f"{name} is required: the bot answers only listed members in listed channels"
        )
    return frozenset(ids)


def _projects(env: Mapping[str, str], name: str) -> dict[int, str]:
    """`omh=111,222;rosetta=333`: each project with its channel IDs."""
    raw = env.get(name, "")
    mapping: dict[int, str] = {}
    for entry in raw.replace("\n", ";").split(";"):
        entry = entry.strip()
        if not entry:
            continue
        project, sep, channels = entry.partition("=")
        project = project.strip()
        if not sep or not PROJECT_RE.fullmatch(project) or project in {".", ".."}:
            raise ConfigError(f"{name}: {entry!r} is not <project>=<channel id>,...")
        ids = _ids({name: channels}, name)
        for channel_id in ids:
            if mapping.get(channel_id, project) != project:
                raise ConfigError(
                    f"{name}: channel {channel_id} is in both {mapping[channel_id]!r} and {project!r}"
                )
            mapping[channel_id] = project
    if not mapping:
        raise ConfigError(
            f"{name} is required: <project>=<channel id>,...;... (the bot answers only there)"
        )
    return mapping


def _spool_root(env: Mapping[str, str], name: str) -> str:
    raw = env.get(name)
    if raw is None:
        return "omh"
    cleaned = raw.strip().strip("/")
    if not cleaned:
        raise ConfigError(f"{name}: must not be empty")
    segments = cleaned.split("/")
    for seg in segments:
        if not PROJECT_RE.fullmatch(seg) or seg in {".", ".."}:
            raise ConfigError(f"{name}: invalid segment {seg!r}")
    return "/".join(segments)


def load_settings(env: Mapping[str, str] | None = None) -> Settings:
    env = os.environ if env is None else env
    return Settings(
        bot_token=_required(env, "DISCORD_BOT_TOKEN"),
        allowed_users=_ids(env, "DISCORD_ALLOWED_USERS"),
        channel_projects=_projects(env, "DISCORD_PROJECTS"),
        weftline_url=env.get("WEFTLINE_URL", "").strip() or "ws://127.0.0.1:8787/plugin/v1",
        plugin_token=_required(env, "DISCORD_PLUGIN_TOKEN"),
        plugin=env.get("DISCORD_PLUGIN", "").strip() or "discord",
        agent=env.get("DISCORD_AGENT", "").strip() or "discord",
        spool_url=env.get("SPOOL_URL", "").strip() or "http://127.0.0.1:8787",
        spool_token=_required(env, "SPOOL_WEFTLINE_TOKEN"),
        spool_root=_spool_root(env, "SPOOL_ROOT"),
        scribe_url=env.get("SCRIBE_URL", "").strip() or "http://127.0.0.1:8790/mcp",
        scribe_token=env.get("SCRIBE_TOKEN", "").strip() or None,
        state_dir=Path(env.get("DISCORD_STATE_DIR", "").strip() or "./.omh-discord"),
    )
