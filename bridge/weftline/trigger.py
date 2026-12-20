#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["weftline-plugin", "httpx", "pyyaml"]
#
# [tool.uv.sources]
# weftline-plugin = { path = "../../../weftline/plugins/client", editable = true }
# ///
"""Bring omh-bridge spool reports back into the weftline conversation.

Registers as a weftline `run.before` mutate hook plugin and long-polls spool
events under `{SPOOL_ROOT}/`. Reports are queued per requester session
and injected as `background` on that session's next run.

Required env:
  TRIGGER_PLUGIN_TOKEN   weftline plugin token (allow: [hook:run.before])
  SPOOL_WEFTLINE_TOKEN   spool bearer token with read access on {SPOOL_ROOT}/
  TRIGGER_PROJECTS       comma-separated project codes to watch under {SPOOL_ROOT}/
Optional env:
  WEFTLINE_URL           default ws://127.0.0.1:8787/plugin/v1
  SPOOL_URL              default http://127.0.0.1:8787
  SPOOL_ROOT             default omh
  TRIGGER_STATE          default ./.trigger-state.json
  TRIGGER_SKIP_SESSION_PREFIXES
                         comma-separated session ID prefixes (such as `discord/`) whose reports
                         another plugin delivers; this plugin drops them
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import signal
import sys
import tempfile
from pathlib import Path
from collections.abc import Callable, Iterable
from typing import Any

import httpx
import yaml
from weftline_plugin import FatalError, WeftlineClient

DEFAULT_WEFTLINE_URL = "ws://127.0.0.1:8787/plugin/v1"
DEFAULT_SPOOL_URL = "http://127.0.0.1:8787"
DEFAULT_SPOOL_ROOT = "omh"
DEFAULT_STATE_PATH = "./.trigger-state.json"

POLL_WAIT_SECONDS = 25
MAX_QUEUE_ITEMS = 200
MAX_HOOK_REPLIES = 64
MAX_REPORT_BYTES = 24 * 1024  # well below weftline's 32 KiB max_added_bytes
MIN_BACKOFF, MAX_BACKOFF = 0.5, 30.0

SEGMENT_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
ULID_RE = re.compile(r"^[0-7][0-9A-HJKMNP-TV-Z]{25}$")
BACKGROUND_TAG_RE = re.compile(r"<(\s*/?\s*background[^>]*)>", re.IGNORECASE)


def is_valid_project(code: str) -> bool:
    return isinstance(code, str) and code not in (".", "..") and bool(SEGMENT_RE.fullmatch(code))


def parse_root(value: str) -> str:
    cleaned = value.strip("/")
    if not cleaned:
        raise ValueError("spool root must not be empty")
    segments = cleaned.split("/")
    for seg in segments:
        if not is_valid_project(seg):
            raise ValueError(f"invalid spool root segment: {seg!r}")
    return "/".join(segments)


def batch_key(project: str, batch: str) -> str:
    return f"{project}/{batch}"


def log(message: str) -> None:
    print(f"trigger: {message}", file=sys.stderr, flush=True)


# Session ID mapping (verified in ../../weftline/crates/weftline/src):
# - `bind: core.session_id` (tools/mod.rs, Bind::SessionId) injects
#   `run.session.to_string()`, formatted by `SessionKey::fmt` (types.rs) as
#   `<plugin>/<name>` (e.g. `cli/default`, `discord/channel-42:user-7`).
# - `hook.call` `params.session` (hooks/mod.rs, Hooks::build_call) sends the
#   exact same `run.session.to_string()` (`<plugin>/<name>`).
# No translation is needed, and the string is kept exactly as given: session names may
# carry spaces, so trimming could merge two sessions. Empty or control-char values are rejected.
def normalize_session_id(raw: Any) -> str | None:
    if not isinstance(raw, str) or not raw or any(ord(c) < 32 or ord(c) == 127 for c in raw):
        return None
    return raw


def split_frontmatter(md: str) -> tuple[str | None, str]:
    """Split leading YAML frontmatter (`---\\n...\\n---`) from markdown body."""
    if not md.startswith("---\n"):
        return None, md
    after_open = md[4:]
    if after_open.startswith("---"):
        rest = after_open[3:]
        for nl in ("\n", "\r\n", ""):
            if rest.startswith(nl) and (nl or rest == ""):
                return "", rest[len(nl):]
    offset = 0
    while (pos := after_open.find("\n---", offset)) != -1:
        after_fence = after_open[pos + 4:]
        if after_fence == "" or after_fence.startswith(("\n", "\r\n")):
            body = after_fence[2:] if after_fence.startswith("\r\n") else after_fence.removeprefix("\n")
            return after_open[:pos], body
        offset = pos + 4
    return None, md


def parse_frontmatter(md: str) -> tuple[dict[str, Any], str]:
    yaml_block, body = split_frontmatter(md)
    if yaml_block is None:
        return {}, md
    parsed = yaml.safe_load(yaml_block)
    if parsed is None:
        return {}, body
    if not isinstance(parsed, dict):
        raise ValueError("frontmatter is not a mapping")
    return parsed, body


def normalize_ulid(stem: str) -> str | None:
    upper = stem.upper()
    return upper if ULID_RE.fullmatch(upper) else None


def extract_title(body: str, fallback: str) -> str:
    for line in body.splitlines():
        if line.startswith("# ") and (title := line[2:].strip()):
            return title
    return fallback


def format_draft_report(batch: str, run_fallback: str, md: str) -> str:
    fm, body = parse_frontmatter(md)
    run_id = str(fm.get("run") or run_fallback)
    digest = str(fm.get("digest") or "unknown")
    covers_raw = fm.get("covers")
    if isinstance(covers_raw, list) and covers_raw:
        covers = ", ".join(str(item) for item in covers_raw)
    elif isinstance(covers_raw, str) and covers_raw.strip():
        covers = covers_raw.strip()
    else:
        covers = "none"
    title = extract_title(body, run_id)
    return (
        f"Draft for run {run_id} in batch {batch}: {title} "
        f"(digest {digest}, covers {covers}). "
        f"Approve with digest {digest}, or ask for changes."
    )


def format_coverage_report(batch: str, md: str) -> str | None:
    fm, body = parse_frontmatter(md)
    if fm.get("ok") is not False:
        return None
    errors: list[str] = []
    in_errors = False
    for line in body.splitlines():
        stripped = line.strip()
        if stripped == "## Errors":
            in_errors = True
        elif in_errors:
            if stripped.startswith("## "):
                break
            if stripped.startswith("- "):
                errors.append(stripped[2:].strip())
    if errors:
        return f"Coverage errors in batch {batch}:\n" + "\n".join(f"- {e}" for e in errors)
    return f"Coverage check failed in batch {batch}."


def format_status_report(
    batch: str, md: str, prev_runs: dict[str, str]
) -> tuple[str | None, dict[str, str]]:
    fm, _ = parse_frontmatter(md)
    runs_raw = fm.get("runs")
    current_runs: dict[str, str] = {}
    if isinstance(runs_raw, dict):
        for run_id, info in runs_raw.items():
            if isinstance(info, dict) and isinstance(info.get("state"), str) and info["state"]:
                current_runs[str(run_id)] = info["state"]

    changes: list[str] = []
    for run_id in sorted(current_runs):
        new_state, old_state = current_runs[run_id], prev_runs.get(run_id)
        if old_state != new_state:
            if old_state is None:
                changes.append(f"Batch {batch} run {run_id}: {new_state}")
            else:
                changes.append(f"Batch {batch} run {run_id}: {old_state} → {new_state}")
    return ("\n".join(changes) if changes else None), current_runs


def format_log_report(batch: str, md: str) -> str | None:
    _, body = split_frontmatter(md)
    text = body.strip()
    if not text:
        return None
    return f"Batch {batch} log:\n{text}" if "\n" in text else f"Batch {batch} log: {text}"


def _truncate_utf8(text: str, max_bytes: int) -> str:
    raw = text.encode("utf-8")
    if len(raw) <= max_bytes:
        return text
    end = max(0, max_bytes)
    while end > 0 and (raw[end] & 0xC0) == 0x80:
        end -= 1
    return raw[:end].decode("utf-8", errors="ignore")


def sanitize_background_text(text: str) -> str:
    return BACKGROUND_TAG_RE.sub(r"[\1]", text).replace("\0", "")


def pack_reports(reports: list[str], max_bytes: int = MAX_REPORT_BYTES) -> str:
    """Pack reports oldest-first within max_bytes, noting how many were dropped."""
    if not reports:
        return ""
    sanitized = [sanitize_background_text(r) for r in reports]
    sep = "\n\n"
    sep_bytes = len(sep.encode("utf-8"))
    budget = max(256, max_bytes - 80)  # reserve room for drop notice

    chosen: list[str] = []
    used = 0
    dropped = 0
    for idx, item in enumerate(sanitized):
        needed = len(item.encode("utf-8")) + (sep_bytes if chosen else 0)
        if used + needed <= budget:
            chosen.append(item)
            used += needed
        elif not chosen:
            chosen.append(_truncate_utf8(item, budget) + "...")
            dropped = len(sanitized) - idx - 1
            break
        else:
            dropped = len(sanitized) - idx
            break

    text = sep.join(chosen)
    if dropped > 0:
        text = f"{text}\n\n[... {dropped} more report(s) omitted due to size limit]"
    return text


class TriggerState:
    """Persistent state stored atomically as JSON."""

    def __init__(
        self,
        path: Path,
        *,
        accepts: Callable[[str], bool] | None = None,
        outbox: bool = False,
    ) -> None:
        self.path = path
        # Sessions this plugin reports to; reports for others are dropped.
        self.accepts = accepts
        # Also keep each routed report in `outbox` until a front end has posted it.
        self.track_outbox = outbox
        self.outbox: list[dict[str, str]] = []
        self.cursor: int | None = None
        self.etags: dict[str, str] = {}
        self.last_runs: dict[str, dict[str, str]] = {}
        self.batch_sessions: dict[str, str] = {}
        self.queues: dict[str, list[str]] = {}
        self.unrouted: dict[str, list[str]] = {}
        self.hook_replies: dict[str, dict[str, Any]] = {}

    def load(self) -> None:
        if not self.path.exists():
            return
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            log(f"warning: could not read state {self.path}: {exc}; starting fresh")
            return
        if not isinstance(data, dict):
            return
        cursor = data.get("cursor")
        if isinstance(cursor, int) and not isinstance(cursor, bool):
            self.cursor = cursor
        if isinstance(data.get("etags"), dict):
            self.etags = {str(k): v for k, v in data["etags"].items() if isinstance(v, str)}
        if isinstance(data.get("last_runs"), dict):
            self.last_runs = {
                str(b): {str(r): s for r, s in runs.items() if isinstance(s, str)}
                for b, runs in data["last_runs"].items()
                if isinstance(runs, dict)
            }
        if isinstance(data.get("batch_sessions"), dict):
            self.batch_sessions = {
                str(b): s
                for b, raw in data["batch_sessions"].items()
                if (s := normalize_session_id(raw)) is not None
            }
        for attr in ("queues", "unrouted"):
            raw_map = data.get(attr)
            if isinstance(raw_map, dict):
                setattr(
                    self,
                    attr,
                    {
                        str(k): [str(x) for x in items[-MAX_QUEUE_ITEMS:]]
                        for k, items in raw_map.items()
                        if isinstance(items, list) and items
                    },
                )
        if isinstance(data.get("outbox"), list):
            self.outbox = [
                {"session": s, "report": item["report"]}
                for item in data["outbox"][-MAX_QUEUE_ITEMS:]
                if isinstance(item, dict)
                and (s := normalize_session_id(item.get("session"))) is not None
                and isinstance(item.get("report"), str)
            ]
        if isinstance(data.get("hook_replies"), dict):
            self.hook_replies = {
                str(hid): rep
                for hid, rep in list(data["hook_replies"].items())[-MAX_HOOK_REPLIES:]
                if isinstance(rep, dict)
            }

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "cursor": self.cursor,
            "etags": self.etags,
            "last_runs": self.last_runs,
            "batch_sessions": self.batch_sessions,
            "queues": self.queues,
            "unrouted": self.unrouted,
            "hook_replies": self.hook_replies,
        }
        if self.outbox:
            payload["outbox"] = self.outbox
        encoded = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
        fd, tmp_name = tempfile.mkstemp(
            dir=str(self.path.parent), prefix=f".{self.path.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(encoded)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_name, self.path)
        except Exception:
            with contextlib.suppress(OSError):
                os.unlink(tmp_name)
            raise

    def enqueue_for_session(self, session: str, report: str) -> None:
        if self.accepts is not None and not self.accepts(session):
            return
        if self.track_outbox:
            self.outbox.append({"session": session, "report": report})
            if len(self.outbox) > MAX_QUEUE_ITEMS:
                del self.outbox[:-MAX_QUEUE_ITEMS]
        q = self.queues.setdefault(session, [])
        q.append(report)
        if len(q) > MAX_QUEUE_ITEMS:
            del q[:-MAX_QUEUE_ITEMS]

    def enqueue_unrouted(self, project: str, batch: str, report: str) -> None:
        q = self.unrouted.setdefault(batch_key(project, batch), [])
        q.append(report)
        if len(q) > MAX_QUEUE_ITEMS:
            del q[:-MAX_QUEUE_ITEMS]

    def set_batch_session(self, project: str, batch: str, session: str) -> int:
        key = batch_key(project, batch)
        self.batch_sessions[key] = session
        pending = self.unrouted.pop(key, [])
        for report in pending:
            self.enqueue_for_session(session, report)
        return len(pending)

    def remember_hook_reply(self, hook_id: str, reply: dict[str, Any]) -> None:
        self.hook_replies[hook_id] = reply
        while len(self.hook_replies) > MAX_HOOK_REPLIES:
            del self.hook_replies[next(iter(self.hook_replies))]


class SpoolTrigger:
    """Coordinates spool polling and weftline run.before hook replies."""

    def __init__(
        self,
        *,
        spool_url: str,
        spool_token: str,
        root: str,
        projects: Iterable[str],
        state: TriggerState,
    ) -> None:
        self.spool_url = spool_url.rstrip("/")
        self.spool_token = spool_token
        self.root = root.strip("/")
        self.projects = frozenset(projects)
        self.state = state

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.spool_token}"}

    async def _get_object(self, http: httpx.AsyncClient, key: str) -> tuple[str | None, str | None]:
        resp = await http.get(f"{self.spool_url}/o/{key}", headers=self._headers())
        if resp.status_code == 404:
            return None, None
        resp.raise_for_status()
        etag = resp.headers.get("etag", "").strip().strip('"') or None
        return resp.text, etag

    async def resolve_batch_session(
        self, http: httpx.AsyncClient, project: str, batch: str
    ) -> str | None:
        """Find requester_session from the earliest ULID triage intent for batch."""
        if (cached := self.state.batch_sessions.get(batch_key(project, batch))) is not None:
            return cached

        intent_prefix = f"{self.root}/{project}/batches/{batch}/intent/"
        resp = await http.get(
            f"{self.spool_url}/o", params={"prefix": intent_prefix}, headers=self._headers()
        )
        resp.raise_for_status()
        items = resp.json()
        if not isinstance(items, list):
            return None

        candidates: list[tuple[str, dict[str, Any]]] = []
        for item in items:
            if not isinstance(item, dict) or not isinstance(item.get("key"), str):
                continue
            key = item["key"]
            if not key.startswith(intent_prefix):
                continue
            name = key[len(intent_prefix):]
            if "/" not in name and name.endswith(".md") and (ulid := normalize_ulid(name[:-3])):
                candidates.append((ulid, item))

        for _, item in sorted(candidates, key=lambda pair: pair[0]):
            fm = item.get("frontmatter")
            if isinstance(fm, dict) and fm.get("kind") == "triage":
                if (sess := normalize_session_id(fm.get("requester_session"))) is not None:
                    self.state.set_batch_session(project, batch, sess)
                    return sess
            text, _ = await self._get_object(http, item["key"])
            if text is None:
                continue
            try:
                full_fm, _ = parse_frontmatter(text)
            except (ValueError, yaml.YAMLError):
                continue
            if full_fm.get("kind") == "triage":
                if (sess := normalize_session_id(full_fm.get("requester_session"))) is not None:
                    self.state.set_batch_session(project, batch, sess)
                    return sess
        return None

    async def process_event(self, http: httpx.AsyncClient, event: dict[str, Any]) -> None:
        if event.get("op") != "put":
            return
        key = event.get("key")
        root_prefix = f"{self.root}/"
        if not isinstance(key, str) or not key.startswith(root_prefix):
            return
        rest = key[len(root_prefix):].split("/")
        if len(rest) < 4:
            return
        project, section, batch = rest[0], rest[1], rest[2]
        if project not in self.projects or section != "batches" or not batch:
            return
        tail = rest[3:]

        if tail[0] == "intent":
            if batch_key(project, batch) not in self.state.batch_sessions:
                if (session := await self.resolve_batch_session(http, project, batch)) is not None:
                    log(f"routed batch {project}/{batch} -> {session}")
            return

        if len(tail) == 2 and tail[0] == "drafts" and tail[1].endswith(".md"):
            kind, run_fallback = "draft", tail[1][:-3]
        elif len(tail) == 1 and tail[0] == "coverage.md":
            kind, run_fallback = "coverage", ""
        elif len(tail) == 1 and tail[0] == "status.md":
            kind, run_fallback = "status", ""
        elif len(tail) == 2 and tail[0] == "log" and tail[1].endswith(".md"):
            kind, run_fallback = "log", ""
        else:
            return

        event_etag = event.get("etag")
        if isinstance(event_etag, str) and self.state.etags.get(key) == event_etag:
            return

        text, fetched_etag = await self._get_object(http, key)
        if text is None:
            return
        # Dedupe on the content actually fetched: several events for one key can all
        # GET the same (newest) object, and only the first of them should report it.
        effective_etag = fetched_etag or (event_etag if isinstance(event_etag, str) else "") or ""
        if effective_etag and self.state.etags.get(key) == effective_etag:
            return

        try:
            await self.handle_document(http, project, kind, batch, run_fallback, text)
        except (ValueError, yaml.YAMLError) as exc:
            log(f"warning: failed to parse {key}: {exc}")
            if effective_etag:
                self.state.etags[key] = effective_etag
            return
        if effective_etag:
            self.state.etags[key] = effective_etag

    async def handle_document(
        self,
        http: httpx.AsyncClient,
        project: str,
        kind: str,
        batch: str,
        run_fallback: str,
        text: str,
    ) -> None:
        """Turn one new draft, coverage, status or log document into reports.

        A parse error (ValueError, YAMLError) skips the document; any other error leaves state as
        it was, so the event is retried. Subclasses may handle documents differently.
        """
        bkey = batch_key(project, batch)
        report: str | None = None
        updated_runs: dict[str, Any] | None = None
        if kind == "draft":
            report = format_draft_report(batch, run_fallback, text)
        elif kind == "coverage":
            report = format_coverage_report(batch, text)
        elif kind == "status":
            report, updated_runs = format_status_report(batch, text, self.state.last_runs.get(bkey, {}))
        elif kind == "log":
            report = format_log_report(batch, text)

        # Resolve the session before touching state: if this raises, the event is retried
        # with etags/last_runs unchanged, so the report is not lost.
        session = await self.resolve_batch_session(http, project, batch) if report else None
        if updated_runs is not None:
            self.state.last_runs[bkey] = updated_runs
        if not report:
            return
        tagged = f"[{project}] {report}"
        if session is not None:
            self.state.enqueue_for_session(session, tagged)
        else:
            self.state.enqueue_unrouted(project, batch, tagged)

    async def poll_loop(self, stop: asyncio.Event) -> None:
        timeout = httpx.Timeout(connect=10.0, read=POLL_WAIT_SECONDS + 15.0, write=10.0, pool=10.0)
        backoff = MIN_BACKOFF
        root_prefix = f"{self.root}/"
        async with httpx.AsyncClient(timeout=timeout) as http:
            while not stop.is_set():
                try:
                    if self.state.cursor is None:
                        # First start: no `since` starts at the tip. Events that land between the
                        # tip capture and the read come back in this response and are processed below.
                        params = {"prefix": root_prefix, "wait": "0"}
                    else:
                        params = {
                            "prefix": root_prefix,
                            "since": str(self.state.cursor),
                            "wait": str(POLL_WAIT_SECONDS),
                        }
                    resp = await http.get(f"{self.spool_url}/events", params=params, headers=self._headers())
                    resp.raise_for_status()
                    payload = resp.json()
                    dirty = False
                    if self.state.cursor is None:
                        first = [e.get("seq") for e in payload.get("events") or [] if isinstance(e, dict)]
                        first = [q for q in first if isinstance(q, int)]
                        self.state.cursor = min(first) - 1 if first else int(payload.get("cursor", 0))
                        log(f"initialized spool cursor at {self.state.cursor}")
                        dirty = True
                    try:
                        for event in payload.get("events") or []:
                            if not isinstance(event, dict):
                                continue
                            await self.process_event(http, event)
                            seq = event.get("seq")
                            if isinstance(seq, int) and seq > self.state.cursor:
                                self.state.cursor = seq
                            dirty = True
                        new_cursor = payload.get("cursor")
                        if isinstance(new_cursor, int) and new_cursor > self.state.cursor:
                            self.state.cursor = new_cursor
                            dirty = True
                    finally:
                        if dirty:
                            self.state.save()
                    backoff = MIN_BACKOFF
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    log(f"spool poll error: {exc}; retrying in {backoff:.1f}s")
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(stop.wait(), timeout=backoff)
                    backoff = min(MAX_BACKOFF, backoff * 2)

    async def on_hook(self, params: dict[str, Any]) -> dict[str, Any]:
        """weftline run.before mutate hook handler (in-memory only, no spool I/O)."""
        if params.get("point") != "run.before" or params.get("mode") != "mutate":
            return {"action": "continue"}
        hook_id = params.get("hook_id")
        if isinstance(hook_id, str) and hook_id in self.state.hook_replies:
            return self.state.hook_replies[hook_id]

        session = normalize_session_id(params.get("session"))
        if session is None or not self.state.queues.get(session):
            reply: dict[str, Any] = {"action": "continue"}
            if isinstance(hook_id, str) and hook_id:
                self.state.remember_hook_reply(hook_id, reply)
                self.state.save()
            return reply

        reports = self.state.queues.pop(session, [])
        reply = {
            "action": "modify",
            "data": {"background": [{"name": "omh", "text": pack_reports(reports, MAX_REPORT_BYTES)}]},
        }
        if isinstance(hook_id, str) and hook_id:
            self.state.remember_hook_reply(hook_id, reply)
        self.state.save()
        return reply


async def amain() -> int:
    plugin_token = os.environ.get("TRIGGER_PLUGIN_TOKEN", "").strip()
    if not plugin_token:
        log("error: TRIGGER_PLUGIN_TOKEN is not set")
        return 1
    spool_token = os.environ.get("SPOOL_WEFTLINE_TOKEN", "").strip()
    if not spool_token:
        log("error: SPOOL_WEFTLINE_TOKEN is not set")
        return 1

    weftline_url = os.environ.get("WEFTLINE_URL", DEFAULT_WEFTLINE_URL).strip() or DEFAULT_WEFTLINE_URL
    spool_url = os.environ.get("SPOOL_URL", DEFAULT_SPOOL_URL).strip() or DEFAULT_SPOOL_URL
    raw_root = os.environ.get("SPOOL_ROOT")
    if raw_root is None:
        root = DEFAULT_SPOOL_ROOT
    else:
        try:
            root = parse_root(raw_root.strip())
        except ValueError as exc:
            log(f"error: invalid SPOOL_ROOT: {exc}")
            return 1

    raw_projects = os.environ.get("TRIGGER_PROJECTS", "").strip()
    if not raw_projects:
        log("error: TRIGGER_PROJECTS is not set")
        return 1
    projects: list[str] = []
    for part in raw_projects.split(","):
        code = part.strip()
        if not is_valid_project(code):
            log(f"error: invalid project in TRIGGER_PROJECTS: {code!r}")
            return 1
        if code not in projects:
            projects.append(code)

    state_path = Path(os.environ.get("TRIGGER_STATE", DEFAULT_STATE_PATH).strip() or DEFAULT_STATE_PATH)

    skip = tuple(
        p.strip()
        for p in os.environ.get("TRIGGER_SKIP_SESSION_PREFIXES", "").split(",")
        if p.strip()
    )
    state = TriggerState(state_path, accepts=(lambda s: not s.startswith(skip)) if skip else None)
    state.load()
    trigger = SpoolTrigger(
        spool_url=spool_url,
        spool_token=spool_token,
        root=root,
        projects=projects,
        state=state,
    )
    client = WeftlineClient(
        weftline_url, plugin_token, "trigger/0.1.0",
        hooks=["run.before"], on_hook=trigger.on_hook, request_timeout=30,
    )

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(sig, stop.set)

    client_task = asyncio.create_task(client.run())
    poll_task = asyncio.create_task(trigger.poll_loop(stop))
    stop_task = asyncio.create_task(stop.wait())
    code = 0
    try:
        done, _ = await asyncio.wait(
            {client_task, poll_task, stop_task}, return_when=asyncio.FIRST_COMPLETED
        )
        for task in (client_task, poll_task):
            if task in done:
                try:
                    await task
                except (FatalError, Exception) as exc:  # noqa: BLE001
                    log(f"error: {exc}")
                    code = 1
    finally:
        stop.set()
        await client.close()
        for task in (poll_task, client_task, stop_task):
            if not task.done():
                task.cancel()
        await asyncio.gather(poll_task, client_task, stop_task, return_exceptions=True)
    return code


def main() -> int:
    try:
        return asyncio.run(amain())
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
