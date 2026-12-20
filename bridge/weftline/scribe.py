#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["mcp>=1.30,<2", "httpx", "pyyaml"]
# ///
"""MCP tool server that files omh requests and intents in spool.

    uv run --script weftline/scribe.py

Environment:
    SPOOL_URL             Spool base URL (default: http://127.0.0.1:8787)
    SPOOL_WEFTLINE_TOKEN  Required Bearer token for spool
    SPOOL_ROOT            Spool key root (default: omh); keys go to <root>/<project>/...
    SCRIBE_PROJECTS       Required comma-separated project codes. Every tool takes `project`;
                          bind it (e.g. to `discord.project`) so the model cannot choose.
                          With one project, a call without `project` uses it.
    SCRIBE_HOST           Listen host (default: 127.0.0.1)
    SCRIBE_PORT           Listen port (default: 8790)
    SCRIBE_TOKEN          Optional Bearer token required on /mcp
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import hmac
import json
import os
import re
import secrets
import sys
import time
from datetime import datetime, timezone
from typing import Any
from urllib.parse import quote

import httpx
import uvicorn
import yaml
from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent, ToolAnnotations

CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
DIGEST_RE = re.compile(r"^[0-9a-f]{8}$")
ULID_RE = re.compile(r"^[0-7][0-9A-HJKMNP-TV-Z]{25}$")
MAX_LIST_ITEMS = 50
HTTP_TIMEOUT = 15.0

READ_ONLY = ToolAnnotations(
    readOnlyHint=True, destructiveHint=False, idempotentHint=True
)
WRITES = ToolAnnotations(
    readOnlyHint=False, destructiveHint=False, idempotentHint=False
)
DESTRUCTIVE = ToolAnnotations(
    readOnlyHint=False, destructiveHint=True, idempotentHint=False
)


def _ok(text: str) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=text)], isError=False)


def _err(text: str) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=text)], isError=True)


def is_valid_id(value: str) -> bool:
    return bool(ID_RE.fullmatch(value)) and value not in {".", ".."}


def is_valid_digest(value: str) -> bool:
    return bool(DIGEST_RE.fullmatch(value))


def parse_root(value: str) -> str:
    """Normalise SPOOL_ROOT, rejecting empty values and invalid segments."""
    root = value.strip().strip("/")
    if not root:
        raise ValueError("must not be empty")
    for segment in root.split("/"):
        if not is_valid_id(segment):
            raise ValueError(f"invalid segment {segment!r}")
    return root


def _validate_session_id(session_id: str) -> str | None:
    if not session_id or any(c in session_id for c in ("\n", "\r", "\x00")) or "-->" in session_id:
        return "invalid session_id"
    return None


def new_ulid() -> str:
    """Generate a 26-char Crockford Base32 ULID (48-bit ms timestamp + 80 random bits)."""
    ms = int(time.time() * 1000) & ((1 << 48) - 1)
    rand = int.from_bytes(os.urandom(10), "big")
    ts_chars = [CROCKFORD[(ms >> shift) & 0x1F] for shift in range(45, -1, -5)]
    rand_chars = [CROCKFORD[(rand >> shift) & 0x1F] for shift in range(75, -1, -5)]
    return "".join(ts_chars + rand_chars)


def _rand_base32(length: int = 4) -> str:
    return "".join(secrets.choice(CROCKFORD) for _ in range(length)).lower()


def _slugify(title: str, max_len: int = 48) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    slug = slug[:max_len].strip("-")
    return slug or "req"


def split_frontmatter(md: str) -> tuple[dict[str, Any] | None, str]:
    """Split leading YAML frontmatter from a markdown document."""
    if not md.startswith("---\n"):
        return None, md
    rest = md[4:]
    if rest.startswith("---\n") or rest == "---":
        body = rest[4:] if rest.startswith("---\n") else ""
        return {}, body
    match = re.search(r"\n---(?:\r?\n|$)", rest)
    if not match:
        return None, md
    raw_yaml = rest[: match.start()]
    body = rest[match.end() :]
    try:
        parsed = yaml.safe_load(raw_yaml)
    except yaml.YAMLError:
        return None, md
    return (parsed if isinstance(parsed, dict) else None), body


def _first_heading(md: str) -> str:
    for line in md.splitlines():
        stripped = line.strip()
        if stripped.startswith("# "):
            return stripped[2:].strip()
    for line in md.splitlines():
        stripped = line.strip()
        if stripped and not stripped.startswith("<!--"):
            return stripped[:120]
    return "(untitled)"


def _format_intent(fields: list[tuple[str, Any]]) -> str:
    # Values are emitted as JSON (valid YAML) so IDs such as `123` or `true` stay strings.
    lines = ["---"]
    for key, val in fields:
        lines.append(f"{key}: {json.dumps(val)}")
    lines.append("---")
    lines.append("")
    return "\n".join(lines)


class SpoolClient:
    def __init__(self, base_url: str, token: str, prefix: str) -> None:
        self.base_url = base_url.rstrip("/")
        self.prefix = prefix.strip("/")
        self._headers = {"Authorization": f"Bearer {token}"}

    def key(self, rel: str) -> str:
        rel = rel.lstrip("/")
        return f"{self.prefix}/{rel}" if self.prefix else rel

    def _obj_url(self, key: str) -> str:
        return f"{self.base_url}/o/{quote(key, safe='/')}"

    @staticmethod
    def describe_http_error(resp: httpx.Response, context: str) -> str:
        if resp.status_code in (401, 403):
            return f"Spool permission error ({resp.status_code}) while {context}: token lacks permission."
        snippet = " ".join(resp.text.strip().split())[:200]
        detail = f": {snippet}" if snippet else ""
        return f"Spool error ({resp.status_code}) while {context}{detail}"

    async def put_if_absent(self, key: str, content: str) -> httpx.Response:
        async with httpx.AsyncClient(timeout=HTTP_TIMEOUT) as client:
            return await client.put(
                self._obj_url(key),
                headers={**self._headers, "If-None-Match": "*"},
                content=content.encode("utf-8"),
            )

    async def get_object(self, key: str) -> httpx.Response:
        async with httpx.AsyncClient(timeout=HTTP_TIMEOUT) as client:
            return await client.get(self._obj_url(key), headers=self._headers)

    async def head_object(self, key: str) -> httpx.Response:
        async with httpx.AsyncClient(timeout=HTTP_TIMEOUT) as client:
            return await client.head(self._obj_url(key), headers=self._headers)

    async def list_prefix(self, prefix: str) -> httpx.Response:
        async with httpx.AsyncClient(timeout=HTTP_TIMEOUT) as client:
            return await client.get(
                f"{self.base_url}/o",
                params={"prefix": prefix},
                headers=self._headers,
            )


class BearerAuthMiddleware:
    """ASGI middleware enforcing Authorization: Bearer <token> when SCRIBE_TOKEN is set."""

    def __init__(self, app: Any, token: str) -> None:
        self.app = app
        self.expected = f"Bearer {token}".encode("utf-8")

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] == "http":
            auth = b""
            for name, value in scope.get("headers", ()):
                if name.lower() == b"authorization":
                    auth = value
                    break
            if not hmac.compare_digest(auth, self.expected):
                body = b'{"error":"unauthorized"}'
                await send(
                    {
                        "type": "http.response.start",
                        "status": 401,
                        "headers": [
                            (b"content-type", b"application/json"),
                            (b"content-length", str(len(body)).encode("ascii")),
                        ],
                    }
                )
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)


class Projects:
    """The projects this server writes to under the spool root."""

    def __init__(self, base_url: str, token: str, root: str, codes: list[str]) -> None:
        self.clients = {
            code: SpoolClient(base_url, token, f"{root}/{code}") for code in codes
        }

    def pick(self, project: str | None) -> SpoolClient | str:
        """The project's client, or why there is none."""
        if project is None:
            if len(self.clients) == 1:
                return next(iter(self.clients.values()))
            return "project is required"
        client = self.clients.get(project)
        if client is None:
            return f"unknown project {project!r}"
        return client


async def unplanned_requests(spool: SpoolClient) -> list[str] | str:
    """Request IDs of the project not in any uncancelled batch's triage intent.

    Returns the sorted IDs, or an error message.
    """
    req_prefix = spool.key("requests/")
    batches_prefix = spool.key("batches/")
    try:
        req_resp = await spool.list_prefix(req_prefix)
        batch_resp = await spool.list_prefix(batches_prefix)
    except httpx.HTTPError as exc:
        return f"Failed to reach spool: {exc}"
    if req_resp.status_code != 200:
        return spool.describe_http_error(req_resp, f"listing {req_prefix}")
    if batch_resp.status_code != 200:
        return spool.describe_http_error(batch_resp, f"listing {batches_prefix}")

    candidates: set[str] = set()
    for item in req_resp.json():
        if not isinstance(item, dict) or not isinstance(item.get("key"), str):
            continue
        key = item["key"]
        if key.startswith(req_prefix) and key.endswith(".md"):
            req_id = key[len(req_prefix) : -3]
            if is_valid_id(req_id):  # a nested or odd key written by hand is not a request
                candidates.add(req_id)

    # Listing frontmatter has scalars only: enough for kind and run, not requests.
    cancelled: set[str] = set()
    triages: list[tuple[str, str]] = []
    for item in batch_resp.json():
        if not isinstance(item, dict) or not isinstance(item.get("key"), str):
            continue
        key = item["key"]
        if not key.startswith(batches_prefix):
            continue
        segments = key[len(batches_prefix) :].split("/")
        if len(segments) != 3 or segments[1] != "intent" or not segments[2].endswith(".md"):
            continue
        if not ULID_RE.fullmatch(segments[2][:-3].upper()):
            continue
        fm = item.get("frontmatter")
        if not isinstance(fm, dict):
            continue
        if fm.get("kind") == "cancel" and not fm.get("run"):
            cancelled.add(segments[0])
        elif fm.get("kind") == "triage":
            triages.append((segments[0], key))

    planned: set[str] = set()
    triage_keys = [key for batch_id, key in triages if batch_id not in cancelled]
    if triage_keys:
        try:
            async with httpx.AsyncClient(timeout=HTTP_TIMEOUT) as client:
                for key in triage_keys:
                    resp = await client.get(spool._obj_url(key), headers=spool._headers)
                    if resp.status_code == 404:
                        continue
                    if resp.status_code != 200:
                        return spool.describe_http_error(resp, f"reading {key}")
                    fm, _ = split_frontmatter(resp.text)
                    if not isinstance(fm, dict):
                        continue
                    reqs = fm.get("requests")
                    if isinstance(reqs, list):
                        planned.update(r for r in reqs if isinstance(r, str))
        except httpx.HTTPError as exc:
            return f"Failed to reach spool: {exc}"

    return sorted(candidates - planned)


def build_server(projects: Projects | SpoolClient, host: str, port: int) -> FastMCP:
    if isinstance(projects, SpoolClient):
        one = projects
        projects = Projects("", "", "", [])
        projects.clients = {one.prefix: one}
    mcp = FastMCP(
        "scribe",
        host=host,
        port=port,
        streamable_http_path="/mcp",
        log_level="WARNING",
    )

    @mcp.tool(name="request_add", annotations=WRITES)
    async def request_add(
        title: str,
        body: str,
        session_id: str,
        id: str | None = None,
        project: str | None = None,
    ) -> CallToolResult:
        """Create a new omh request document in spool."""
        if err := _validate_session_id(session_id):
            return _err(err)
        spool = projects.pick(project)
        if isinstance(spool, str):
            return _err(spool)
        clean_title = " ".join(title.split())
        if not clean_title:
            return _err("title must not be empty")

        if id is not None:
            if not is_valid_id(id):
                return _err(f"invalid request id {id!r}: must match ^[A-Za-z0-9._-]{{1,80}}$ and not be '.' or '..'")
            req_id = id
        else:
            req_id = f"{_slugify(clean_title)}-{_rand_base32(4)}"

        key = spool.key(f"requests/{req_id}.md")
        body_text = body.rstrip()
        if body_text:
            content = f"# {clean_title}\n\n{body_text}\n\n<!-- requester_session: {session_id} -->\n"
        else:
            content = f"# {clean_title}\n\n<!-- requester_session: {session_id} -->\n"

        try:
            resp = await spool.put_if_absent(key, content)
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")

        if resp.status_code in (200, 201):
            return _ok(f"Created request '{req_id}' at {key}")
        if resp.status_code == 412 and id is not None:
            return _err(f"Request '{req_id}' already exists at {key}")
        return _err(spool.describe_http_error(resp, f"writing {key}"))

    @mcp.tool(name="request_list", annotations=READ_ONLY)
    async def request_list(session_id: str, project: str | None = None) -> CallToolResult:
        """List omh requests stored in spool with their titles."""
        if err := _validate_session_id(session_id):
            return _err(err)
        spool = projects.pick(project)
        if isinstance(spool, str):
            return _err(spool)
        req_prefix = spool.key("requests/")
        try:
            resp = await spool.list_prefix(req_prefix)
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")
        if resp.status_code != 200:
            return _err(spool.describe_http_error(resp, f"listing {req_prefix}"))

        items = [
            item
            for item in resp.json()
            if isinstance(item, dict) and isinstance(item.get("key"), str)
            and item["key"].startswith(req_prefix)
            and item["key"].endswith(".md")
        ]
        if not items:
            return _ok("No requests found.")

        shown = items[:MAX_LIST_ITEMS]
        lines: list[str] = []
        try:
            async with httpx.AsyncClient(timeout=HTTP_TIMEOUT) as client:
                for item in shown:
                    k = item["key"]
                    req_id = k[len(req_prefix) : -3]
                    r = await client.get(spool._obj_url(k), headers=spool._headers)
                    title = _first_heading(r.text) if r.status_code == 200 else f"(HTTP {r.status_code})"
                    lines.append(f"- {req_id}: {title}")
        except httpx.HTTPError as exc:
            return _err(f"Failed to fetch request details from spool: {exc}")

        if len(items) > MAX_LIST_ITEMS:
            lines.append(f"... and {len(items) - MAX_LIST_ITEMS} more")
        return _ok("\n".join(lines))

    plan_locks: dict[str, asyncio.Lock] = {}

    @mcp.tool(name="batch_open", annotations=WRITES)
    async def batch_open(
        session_id: str,
        requests: list[str] | None = None,
        batch: str | None = None,
        project: str | None = None,
    ) -> CallToolResult:
        """Open a batch by filing a triage intent for existing request IDs.

        Pass `requests` to plan exactly those request IDs. Omit it (or pass an
        empty list) to plan every request in the project that is not already in
        a triage intent of an uncancelled batch.
        """
        if err := _validate_session_id(session_id):
            return _err(err)
        spool = projects.pick(project)
        if isinstance(spool, str):
            return _err(spool)
        if not requests:
            # Finding the unplanned requests and writing the intent must not interleave with
            # another such call for the project, or both batches would plan the same requests.
            async with plan_locks.setdefault(spool.prefix, asyncio.Lock()):
                return await _open_batch(spool, None, session_id, batch, project)
        return await _open_batch(spool, requests, session_id, batch, project)

    async def _open_batch(
        spool: SpoolClient,
        requests: list[str] | None,
        session_id: str,
        batch: str | None,
        project: str | None,
    ) -> CallToolResult:
        if not requests:
            project_name = project
            if project_name is None:
                project_name = next(
                    (code for code, client in projects.clients.items() if client is spool),
                    spool.prefix,
                )
            pending = await unplanned_requests(spool)
            if isinstance(pending, str):
                return _err(pending)
            if not pending:
                return _err(f"No unplanned requests in project '{project_name}'.")
            requests = pending
        for req_id in requests:
            if not is_valid_id(req_id):
                return _err(f"invalid request id {req_id!r}")

        if batch is not None:
            if not is_valid_id(batch):
                return _err(f"invalid batch id {batch!r}")
            batch_id = batch
        else:
            today = datetime.now(timezone.utc).strftime("%Y%m%d")
            batch_id = f"b-{today}-{_rand_base32(4)}"

        missing: list[str] = []
        try:
            for req_id in requests:
                req_key = spool.key(f"requests/{req_id}.md")
                r = await spool.head_object(req_key)
                if r.status_code == 404:
                    missing.append(req_id)
                elif r.status_code != 200:
                    return _err(spool.describe_http_error(r, f"checking {req_key}"))
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")

        if missing:
            return _err(f"Cannot open batch: unknown request(s): {', '.join(missing)}")

        intent_key = spool.key(f"batches/{batch_id}/intent/{new_ulid()}.md")
        content = _format_intent(
            [
                ("kind", "triage"),
                ("batch", batch_id),
                ("requests", list(requests)),
                ("requester_session", session_id),
            ]
        )
        try:
            resp = await spool.put_if_absent(intent_key, content)
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")

        if resp.status_code in (200, 201):
            listed = ", ".join(requests[:10])
            if len(requests) > 10:
                listed += f", …and {len(requests) - 10} more"
            return _ok(
                f"Opened batch '{batch_id}' ({len(requests)} request(s)) via {intent_key}: {listed}"
            )
        return _err(spool.describe_http_error(resp, f"writing {intent_key}"))

    @mcp.tool(name="batch_status", annotations=READ_ONLY)
    async def batch_status(
        batch: str, session_id: str, project: str | None = None
    ) -> CallToolResult:
        """Summarise a batch's status, runs, mirrored drafts, and coverage."""
        if err := _validate_session_id(session_id):
            return _err(err)
        spool = projects.pick(project)
        if isinstance(spool, str):
            return _err(spool)
        if not is_valid_id(batch):
            return _err(f"invalid batch id {batch!r}")

        status_key = spool.key(f"batches/{batch}/status.md")
        cov_key = spool.key(f"batches/{batch}/coverage.md")
        drafts_prefix = spool.key(f"batches/{batch}/drafts/")

        try:
            status_resp = await spool.get_object(status_key)
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")
        if status_resp.status_code == 404:
            return _ok(f"Batch '{batch}': batch not picked up by the bridge yet.")
        if status_resp.status_code != 200:
            return _err(spool.describe_http_error(status_resp, f"reading {status_key}"))

        status_fm, _ = split_frontmatter(status_resp.text)
        status_fm = status_fm or {}
        reqs = status_fm.get("requests") or []
        if not isinstance(reqs, list):
            reqs = [f"(invalid: {reqs!r})"]
        runs = status_fm.get("runs") or {}

        out = [f"Batch: {batch}"]
        out.append("Requests: " + (", ".join(str(r) for r in reqs) if reqs else "(none)"))

        if isinstance(runs, dict) and runs:
            out.append("Runs:")
            for run_id, info in runs.items():
                state = info.get("state", "unknown") if isinstance(info, dict) else str(info)
                extras: list[str] = []
                if isinstance(info, dict):
                    if info.get("wave") is not None:
                        extras.append(f"wave={info['wave']}")
                    if info.get("approved_digest"):
                        extras.append(f"approved={info['approved_digest']}")
                suffix = f" ({', '.join(extras)})" if extras else ""
                out.append(f"  - {run_id}: {state}{suffix}")
        else:
            out.append("Runs: (none)")

        try:
            drafts_resp = await spool.list_prefix(drafts_prefix)
            cov_resp = await spool.get_object(cov_key)
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")

        draft_lines: list[str] = []
        if drafts_resp.status_code == 200:
            draft_items = [
                item
                for item in drafts_resp.json()
                if isinstance(item, dict) and isinstance(item.get("key"), str)
                and item["key"].startswith(drafts_prefix)
                and item["key"].endswith(".md")
            ][:MAX_LIST_ITEMS]
            try:
                async with httpx.AsyncClient(timeout=HTTP_TIMEOUT) as client:
                    for item in draft_items:
                        dk = item["key"]
                        dr = await client.get(spool._obj_url(dk), headers=spool._headers)
                        if dr.status_code != 200:
                            continue
                        dfm, dbody = split_frontmatter(dr.text)
                        dfm = dfm or {}
                        run_id = dfm.get("run") or dk[len(drafts_prefix) : -3]
                        digest = dfm.get("digest", "?")
                        covers = dfm.get("covers") or []
                        if not isinstance(covers, list):
                            covers = [f"(invalid: {covers!r})"]
                        covers_str = ", ".join(str(c) for c in covers) if covers else "none"
                        title = _first_heading(dbody)
                        draft_lines.append(
                            f"  - {run_id}: {title} [digest={digest}, covers={covers_str}]"
                        )
            except httpx.HTTPError as exc:
                return _err(f"Failed to fetch drafts from spool: {exc}")

        if draft_lines:
            out.append("Drafts:")
            out.extend(draft_lines)
        else:
            out.append("Drafts: (none)")

        if cov_resp.status_code == 200:
            cfm, cbody = split_frontmatter(cov_resp.text)
            cov_ok = bool(cfm.get("ok")) if isinstance(cfm, dict) else False
            out.append(f"Coverage: ok={str(cov_ok).lower()}")
            errors: list[str] = []
            in_errors = False
            for line in cbody.splitlines():
                s = line.strip()
                if s.lower() == "## errors":
                    in_errors = True
                    continue
                if in_errors:
                    if s.startswith("## "):
                        break
                    if s.startswith("- "):
                        errors.append(s[2:].strip())
            if errors:
                out.append("Coverage errors:")
                out.extend(f"  - {e}" for e in errors)
        elif cov_resp.status_code == 404:
            out.append("Coverage: (not computed yet)")
        else:
            out.append(f"Coverage: ({spool.describe_http_error(cov_resp, f'reading {cov_key}')})")

        return _ok("\n".join(out))

    @mcp.tool(name="run_revise", annotations=WRITES)
    async def run_revise(
        batch: str,
        run: str,
        feedback: str,
        session_id: str,
        project: str | None = None,
    ) -> CallToolResult:
        """Write feedback for a run and file a revise intent."""
        if err := _validate_session_id(session_id):
            return _err(err)
        spool = projects.pick(project)
        if isinstance(spool, str):
            return _err(spool)
        if not is_valid_id(batch):
            return _err(f"invalid batch id {batch!r}")
        if not is_valid_id(run):
            return _err(f"invalid run id {run!r}")
        if not feedback.strip():
            return _err("feedback must not be empty")

        # Keep the feedback filename <= 80 chars so the bridge's path segment check accepts it.
        fb_name = f"{run[:50]}-{new_ulid()}.md"
        fb_key = spool.key(f"batches/{batch}/feedback/{fb_name}")
        try:
            fb_resp = await spool.put_if_absent(fb_key, f"# Feedback on {run}\n\n{feedback.rstrip()}\n")
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")
        if fb_resp.status_code not in (200, 201):
            return _err(spool.describe_http_error(fb_resp, f"writing {fb_key}"))

        intent_key = spool.key(f"batches/{batch}/intent/{new_ulid()}.md")
        content = _format_intent(
            [
                ("kind", "revise"),
                ("batch", batch),
                ("run", run),
                ("feedback", fb_key),
                ("requester_session", session_id),
            ]
        )
        try:
            resp = await spool.put_if_absent(intent_key, content)
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")
        if resp.status_code in (200, 201):
            return _ok(f"Filed revise intent for run '{run}' at {intent_key} (feedback: {fb_key})")
        return _err(spool.describe_http_error(resp, f"writing {intent_key}"))

    @mcp.tool(name="run_approve", annotations=WRITES)
    async def run_approve(
        batch: str,
        run: str,
        session_id: str,
        digest: str | None = None,
        project: str | None = None,
    ) -> CallToolResult:
        """File an approve intent for a run's current mirrored draft."""
        if err := _validate_session_id(session_id):
            return _err(err)
        spool = projects.pick(project)
        if isinstance(spool, str):
            return _err(spool)
        if not is_valid_id(batch):
            return _err(f"invalid batch id {batch!r}")
        if not is_valid_id(run):
            return _err(f"invalid run id {run!r}")
        if digest is not None and not is_valid_digest(digest):
            return _err(f"invalid digest {digest!r}: must be 8 lowercase hex characters")

        draft_key = spool.key(f"batches/{batch}/drafts/{run}.md")
        try:
            draft_resp = await spool.get_object(draft_key)
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")
        if draft_resp.status_code == 404:
            return _err(f"Draft not found at {draft_key}")
        if draft_resp.status_code != 200:
            return _err(spool.describe_http_error(draft_resp, f"reading {draft_key}"))

        fm, _ = split_frontmatter(draft_resp.text)
        draft_digest = str(fm.get("digest", "")).strip() if isinstance(fm, dict) else ""
        if not is_valid_digest(draft_digest):
            return _err(f"Draft at {draft_key} is missing a valid 8-char hex digest")
        if digest is not None and digest != draft_digest:
            return _err(
                f"Draft changed since you read it: expected digest {digest}, current is {draft_digest}."
            )

        intent_key = spool.key(f"batches/{batch}/intent/{new_ulid()}.md")
        content = _format_intent(
            [
                ("kind", "approve"),
                ("batch", batch),
                ("run", run),
                ("digest", draft_digest),
                ("requester_session", session_id),
            ]
        )
        try:
            resp = await spool.put_if_absent(intent_key, content)
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")
        if resp.status_code in (200, 201):
            return _ok(f"Approved run '{run}' (digest {draft_digest}) via {intent_key}")
        return _err(spool.describe_http_error(resp, f"writing {intent_key}"))

    @mcp.tool(name="batch_cancel", annotations=DESTRUCTIVE)
    async def batch_cancel(
        batch: str,
        session_id: str,
        run: str | None = None,
        project: str | None = None,
    ) -> CallToolResult:
        """File a cancel intent for a single run or an entire batch."""
        if err := _validate_session_id(session_id):
            return _err(err)
        spool = projects.pick(project)
        if isinstance(spool, str):
            return _err(spool)
        if not is_valid_id(batch):
            return _err(f"invalid batch id {batch!r}")
        if run is not None and not is_valid_id(run):
            return _err(f"invalid run id {run!r}")

        fields: list[tuple[str, str]] = [("kind", "cancel"), ("batch", batch)]
        if run is not None:
            fields.append(("run", run))
        fields.append(("requester_session", session_id))

        intent_key = spool.key(f"batches/{batch}/intent/{new_ulid()}.md")
        try:
            resp = await spool.put_if_absent(intent_key, _format_intent(fields))
        except httpx.HTTPError as exc:
            return _err(f"Failed to reach spool: {exc}")
        if resp.status_code in (200, 201):
            target = f"run '{run}' in batch '{batch}'" if run else f"batch '{batch}'"
            return _ok(f"Filed cancel intent for {target} at {intent_key}")
        return _err(spool.describe_http_error(resp, f"writing {intent_key}"))

    return mcp


def main() -> None:
    parser = argparse.ArgumentParser(
        description="MCP tool server that files omh requests and intents in spool."
    )
    parser.parse_args()

    token = os.environ.get("SPOOL_WEFTLINE_TOKEN", "").strip()
    if not token:
        print("scribe: SPOOL_WEFTLINE_TOKEN is required", file=sys.stderr, flush=True)
        sys.exit(1)

    spool_url = os.environ.get("SPOOL_URL", "http://127.0.0.1:8787").strip()
    raw_root = os.environ.get("SPOOL_ROOT", "omh")
    try:
        root = parse_root(raw_root)
    except ValueError as exc:
        print(f"scribe: invalid SPOOL_ROOT {raw_root!r}: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)
    raw_projects = os.environ.get("SCRIBE_PROJECTS", "")
    codes = [c.strip() for c in raw_projects.split(",") if c.strip()]
    if not codes:
        print(
            "scribe: SCRIBE_PROJECTS is required (comma-separated project codes)",
            file=sys.stderr,
            flush=True,
        )
        sys.exit(1)
    for code in codes:
        if not is_valid_id(code):
            print(f"scribe: invalid project code {code!r} in SCRIBE_PROJECTS", file=sys.stderr, flush=True)
            sys.exit(1)
    host = os.environ.get("SCRIBE_HOST", "127.0.0.1").strip()
    raw_port = os.environ.get("SCRIBE_PORT", "8790").strip()
    try:
        port = int(raw_port)
        if not (1 <= port <= 65535):
            raise ValueError
    except ValueError:
        print(f"scribe: invalid SCRIBE_PORT {raw_port!r}", file=sys.stderr, flush=True)
        sys.exit(1)

    scribe_token = os.environ.get("SCRIBE_TOKEN", "").strip() or None
    if not scribe_token and host not in ("127.0.0.1", "localhost", "::1"):
        print(f"scribe: SCRIBE_TOKEN is required when listening on {host}", file=sys.stderr, flush=True)
        sys.exit(1)
    projects = Projects(spool_url, token, root, codes)
    mcp = build_server(projects, host, port)
    app: Any = mcp.streamable_http_app()
    if scribe_token:
        app = BearerAuthMiddleware(app, scribe_token)

    print(
        f"scribe: http://{host}:{port}/mcp (spool={spool_url.rstrip('/')}, root={root}, projects={','.join(projects.clients)})",
        file=sys.stderr,
        flush=True,
    )
    config = uvicorn.Config(app, host=host, port=port, log_level="warning")
    server = uvicorn.Server(config)
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(server.serve())


if __name__ == "__main__":
    main()
