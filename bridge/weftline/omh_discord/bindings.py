"""Persistent strict 1:1 channel <-> project bindings in `bindings.json`.

Writes are atomic (0o600 temp file + fsync + os.replace); corrupt files are renamed
aside (`bindings.json.corrupt.<ns>`) so startup never crashes or silently overwrites them.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import tempfile
import time
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final, Literal

from omh_discord.scribe_ops import is_valid_id

logger = logging.getLogger(__name__)

_SCHEMA_VERSION: Final = 1
BINDINGS_FILENAME: Final = "bindings.json"

BindingState = Literal["pending", "ok"]
MarkState = Literal["pending", "ok", "error"]
_VALID_STATES: Final = frozenset({"pending", "ok"})


class BindingError(Exception):
    """Base error for channel-project binding operations."""


class BindingConflictError(BindingError):
    """Raised when a project is already bound to a different channel without force=True."""

    def __init__(
        self,
        project: str,
        current_channel_id: int,
        requested_channel_id: int,
    ) -> None:
        self.project = project
        self.current_channel_id = current_channel_id
        self.requested_channel_id = requested_channel_id
        super().__init__(
            f"Project {project!r} is already bound to channel <#{current_channel_id}> "
            f"(id={current_channel_id})."
        )


@dataclass(frozen=True, slots=True)
class Binding:
    channel_id: int
    project: str
    state: BindingState
    bound_by: int
    updated_at: str


def _utc_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_int_id(value: Any, label: str) -> int:
    if isinstance(value, bool):
        raise TypeError(f"{label} must be an integer, not bool")
    if isinstance(value, int) and value > 0:
        return value
    if isinstance(value, str) and value.isascii() and value.isdigit() and int(value) > 0:
        return int(value)
    raise ValueError(f"invalid {label}: {value!r}")


def _rename_corrupt(path: Path) -> Path | None:
    target = path.with_name(f"{path.name}.corrupt.{time.time_ns()}")
    try:
        os.replace(path, target)
        return target
    except OSError:
        logger.warning("Failed to rename corrupt bindings store %s", path, exc_info=True)
        return None


def _write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
    )
    tmp_path = Path(tmp_name)
    closed = False
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as handle:
            closed = True
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        if not closed:
            with contextlib.suppress(OSError):
                os.close(fd)
        with contextlib.suppress(OSError):
            tmp_path.unlink()
        raise


def _parse_entry(raw: Any) -> Binding:
    if not isinstance(raw, dict):
        raise TypeError("binding entry must be an object")
    channel_id = _parse_int_id(raw.get("channel_id"), "channel_id")
    project = raw.get("project")
    if not is_valid_id(project):
        raise ValueError(f"invalid project id: {project!r}")
    state = raw.get("state")
    if state not in _VALID_STATES:
        raise ValueError(f"invalid binding state: {state!r}")
    bound_by = _parse_int_id(raw.get("bound_by"), "bound_by")
    updated_at = raw.get("updated_at")
    if not isinstance(updated_at, str) or not updated_at:
        raise ValueError(f"invalid updated_at: {updated_at!r}")
    return Binding(
        channel_id=channel_id,
        project=project,
        state=state,
        bound_by=bound_by,
        updated_at=updated_at,
    )


def _load_sync(path: Path) -> tuple[dict[int, Binding], dict[str, int]]:
    try:
        raw_bytes = path.read_bytes()
    except FileNotFoundError:
        return {}, {}
    except OSError:
        logger.warning("Failed to read bindings store %s", path, exc_info=True)
        return {}, {}

    try:
        data = json.loads(raw_bytes.decode("utf-8"))
        if not isinstance(data, dict) or data.get("version") != _SCHEMA_VERSION:
            raise ValueError("unsupported bindings store schema")
        entries = data.get("bindings")
        if not isinstance(entries, list):
            raise TypeError("bindings must be a list")
        by_channel: dict[int, Binding] = {}
        by_project: dict[str, int] = {}
        for entry in entries:
            rec = _parse_entry(entry)
            if rec.channel_id in by_channel:
                raise ValueError(f"duplicate channel_id {rec.channel_id}")
            if rec.project in by_project:
                raise ValueError(f"duplicate project {rec.project!r}")
            by_channel[rec.channel_id] = rec
            by_project[rec.project] = rec.channel_id
        return by_channel, by_project
    except (UnicodeDecodeError, ValueError, TypeError):
        logger.warning(
            "Corrupt bindings store %s; renaming aside and starting empty", path
        )
        _rename_corrupt(path)
        return {}, {}


class Bindings:
    """In-memory + durable 1:1 mapping between Discord channels and omh projects."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._by_channel, self._by_project = _load_sync(self.path)

    @classmethod
    def in_dir(cls, state_dir: Path) -> Bindings:
        return cls(Path(state_dir) / BINDINGS_FILENAME)

    def _save(self) -> None:
        payload = {
            "version": _SCHEMA_VERSION,
            "bindings": [
                {
                    "channel_id": str(b.channel_id),
                    "project": b.project,
                    "state": b.state,
                    "bound_by": str(b.bound_by),
                    "updated_at": b.updated_at,
                }
                for b in sorted(self._by_channel.values(), key=lambda x: x.channel_id)
            ],
        }
        data = json.dumps(payload, indent=2, ensure_ascii=False).encode("utf-8") + b"\n"
        _write_atomic(self.path, data)

    def bind(
        self,
        channel: int,
        project: str,
        user: int,
        *,
        force: bool = False,
        state: BindingState = "pending",
    ) -> Binding:
        """Bind `channel` to `project` (strict 1:1).

        If `project` is already bound to another channel, raises BindingConflictError
        unless `force=True` (which moves the binding to `channel`). If `channel` was
        previously bound to another project, that binding is replaced.
        """
        if not is_valid_id(project):
            raise BindingError(f"invalid project id: {project!r}")
        if state not in _VALID_STATES:
            raise BindingError(f"invalid binding state: {state!r}")
        try:
            channel_id = _parse_int_id(channel, "channel")
            user_id = _parse_int_id(user, "user")
        except (ValueError, TypeError) as exc:
            raise BindingError(str(exc)) from exc

        existing_ch = self._by_project.get(project)
        if existing_ch is not None and existing_ch != channel_id:
            if not force:
                raise BindingConflictError(
                    project=project,
                    current_channel_id=existing_ch,
                    requested_channel_id=channel_id,
                )
            self._by_channel.pop(existing_ch, None)
            self._by_project.pop(project, None)

        old_binding = self._by_channel.get(channel_id)
        if old_binding is not None and old_binding.project != project:
            self._by_project.pop(old_binding.project, None)

        rec = Binding(
            channel_id=channel_id,
            project=project,
            state=state,
            bound_by=user_id,
            updated_at=_utc_now(),
        )
        self._by_channel[channel_id] = rec
        self._by_project[project] = channel_id
        self._save()
        return rec

    def clear(self, channel: int) -> Binding | None:
        """Remove the binding for `channel`, returning it if one existed."""
        rec = self._by_channel.pop(channel, None)
        if rec is None:
            return None
        self._by_project.pop(rec.project, None)
        self._save()
        return rec

    def get_by_channel(
        self, channel_id: int, parent_id: int | None = None
    ) -> Binding | None:
        """Return the Binding for `channel_id`, falling back to `parent_id` (thread -> parent)."""
        rec = self._by_channel.get(channel_id)
        if rec is not None:
            return rec
        if parent_id is not None:
            return self._by_channel.get(parent_id)
        return None

    def get_by_project(self, project: str) -> Binding | None:
        """Return the Binding for `project`, or None."""
        ch = self._by_project.get(project)
        return self._by_channel.get(ch) if ch is not None else None

    def project_of(
        self,
        channel_id: int,
        parent_id: int | None = None,
        *,
        include_pending: bool = False,
    ) -> str | None:
        """Return the project bound to `channel_id` (or `parent_id` for a thread).

        By default returns only enabled (`state == 'ok'`) bindings; pass
        `include_pending=True` to include pending bindings.
        """
        rec = self.get_by_channel(channel_id, parent_id)
        if rec is None:
            return None
        if not include_pending and rec.state != "ok":
            return None
        return rec.project

    def channel_of(
        self, project: str, *, include_pending: bool = True
    ) -> int | None:
        """Return the channel ID bound to `project`, or None."""
        rec = self.get_by_project(project)
        if rec is None:
            return None
        if not include_pending and rec.state != "ok":
            return None
        return rec.channel_id

    def is_ok(self, project: str) -> bool:
        """Return True iff `project` is currently bound with state == 'ok'."""
        rec = self.get_by_project(project)
        return rec is not None and rec.state == "ok"

    def active_projects(self) -> frozenset[str]:
        """Return all projects bound with state == 'ok'."""
        return frozenset(
            rec.project for rec in self._by_channel.values() if rec.state == "ok"
        )

    def all_projects(self) -> frozenset[str]:
        """Return all bound projects (both 'pending' and 'ok'), e.g. for spool watching."""
        return frozenset(self._by_project.keys())

    def all_bindings(self) -> tuple[Binding, ...]:
        """Return a snapshot of all bindings sorted by channel_id."""
        return tuple(
            sorted(self._by_channel.values(), key=lambda x: x.channel_id)
        )

    def mark(self, project: str, state: MarkState) -> Binding | None:
        """Update a bound project's state ('pending' | 'ok') or clear it on 'error'.

        Returns the updated (or removed, for 'error') Binding, or None if not bound.
        """
        if state not in ("pending", "ok", "error"):
            raise BindingError(f"invalid mark state: {state!r}")
        ch = self._by_project.get(project)
        if ch is None:
            return None
        if state == "error":
            return self.clear(ch)
        rec = self._by_channel[ch]
        updated = replace(rec, state=state, updated_at=_utc_now())
        self._by_channel[ch] = updated
        self._save()
        return updated
