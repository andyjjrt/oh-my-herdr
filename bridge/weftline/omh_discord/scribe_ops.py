"""Pure async spool operations for the bridge v2 front-end plugin.

All operations speak the v2 directory protocol (bridge/PROTOCOL.md) directly against
a SpoolClient and return typed dataclasses instead of formatted English strings.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import secrets
import time
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Final
from urllib.parse import quote

import httpx
import yaml

CROCKFORD: Final = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
ID_RE: Final = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
DIGEST_RE: Final = re.compile(r"^[0-9a-f]{8}$")
ULID_RE: Final = re.compile(r"^[0-7][0-9A-HJKMNP-TV-Z]{25}$")
MAX_SESSION_ID_LEN: Final = 256
MAX_LIST_ITEMS: Final = 50
HTTP_TIMEOUT: Final = 15.0
_MAX_AUTO_ID_RETRIES: Final = 5
_MAX_CAS_RETRIES: Final = 5

CANCELLABLE_RUN_STATES: Final = frozenset(
    {"draft", "revising", "approval_rejected", "queued"}
)
EXCLUDED_REQUEST_STATES: Final = frozenset(
    {"submitted", "in_draft", "approved", "done", "deferred", "rejected"}
)


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------


class ScribeError(Exception):
    """Base error for scribe operations."""


class ValidationError(ScribeError):
    """Caller supplied an invalid argument."""


class NotFoundError(ScribeError):
    """Requested spool object or eligible item does not exist."""


class ConflictError(ScribeError):
    """Precondition or state conflict (already exists, digest mismatch, non-draft run, CAS)."""


class SpoolError(ScribeError):
    """Transport failure, unexpected HTTP status, or malformed spool document."""


# ---------------------------------------------------------------------------
# Return dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class RequestCreated:
    project: str
    request_id: str
    key: str
    title: str


@dataclass(frozen=True, slots=True)
class RequestSummary:
    request_id: str
    title: str
    state: str


@dataclass(frozen=True, slots=True)
class RequestListResult:
    project: str
    items: tuple[RequestSummary, ...]
    total: int
    truncated: bool


@dataclass(frozen=True, slots=True)
class PlanSubmitted:
    project: str
    submission_id: str
    intent_key: str
    requests: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class SubmissionInfo:
    submission_id: str
    state: str
    requests: tuple[str, ...]
    uncovered: tuple[str, ...]
    reason: str | None
    started_at: str | None
    updated_at: str | None


@dataclass(frozen=True, slots=True)
class RequestStateInfo:
    request_id: str
    state: str
    submission: str | None
    run: str | None
    reason: str | None
    updated_at: str | None


@dataclass(frozen=True, slots=True)
class DraftInfo:
    run: str
    title: str
    digest: str
    covers: tuple[str, ...]
    submission: str | None
    updated_at: str | None


@dataclass(frozen=True, slots=True)
class ProjectStatus:
    project: str
    status_present: bool
    requests: tuple[RequestStateInfo, ...]
    unplanned: tuple[str, ...]
    submissions: tuple[SubmissionInfo, ...]
    drafts: tuple[DraftInfo, ...]


@dataclass(frozen=True, slots=True)
class ReviseFiled:
    project: str
    run: str
    intent_id: str
    intent_key: str
    feedback_key: str


@dataclass(frozen=True, slots=True)
class ApproveFiled:
    project: str
    run: str
    digest: str
    intent_id: str
    intent_key: str
    message: str


@dataclass(frozen=True, slots=True)
class CancelFiled:
    project: str
    run: str
    intent_id: str
    intent_key: str


@dataclass(frozen=True, slots=True)
class ProjectRegistered:
    project: str
    key: str
    state: str
    repo: str | None
    created: bool


# ---------------------------------------------------------------------------
# Shared validation & formatting helpers
# ---------------------------------------------------------------------------


def is_valid_id(value: Any) -> bool:
    """Return True if value matches the protocol ID rule (^[A-Za-z0-9._-]{1,80}$, not . or ..)."""
    return isinstance(value, str) and bool(ID_RE.fullmatch(value)) and value not in {".", ".."}


def is_valid_digest(value: Any) -> bool:
    """Return True if value is an 8-character lowercase hex digest."""
    return isinstance(value, str) and bool(DIGEST_RE.fullmatch(value))


def is_valid_ulid(value: Any) -> bool:
    """Return True if value is a 26-character Crockford Base32 ULID (case-insensitive)."""
    return isinstance(value, str) and bool(ULID_RE.fullmatch(value.upper()))


def normalize_ulid(value: Any) -> str:
    """Validate and return an uppercase 26-character ULID."""
    if not is_valid_ulid(value):
        raise ValidationError(f"invalid ULID {value!r}")
    return value.upper()


def validate_id(value: Any, label: str = "id") -> str:
    """Validate a protocol ID or raise ValidationError."""
    if not is_valid_id(value):
        raise ValidationError(
            f"invalid {label} {value!r}: must match ^[A-Za-z0-9._-]{{1,80}}$ and not be '.' or '..'"
        )
    return value


def validate_digest(value: Any) -> str:
    """Validate an 8-char lowercase hex digest or raise ValidationError."""
    if not is_valid_digest(value):
        raise ValidationError(
            f"invalid digest {value!r}: must be 8 lowercase hex characters"
        )
    return value


def validate_session_id(session_id: Any) -> str:
    """Validate a session ID: non-empty string with no C0 controls (< 0x20) or DEL (0x7f)."""
    if not isinstance(session_id, str) or not session_id:
        raise ValidationError("invalid session_id: must be a non-empty string")
    if len(session_id) > MAX_SESSION_ID_LEN:
        raise ValidationError(
            f"invalid session_id: length exceeds {MAX_SESSION_ID_LEN} characters"
        )
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in session_id):
        raise ValidationError(
            "invalid session_id: must not contain control characters or DEL"
        )
    return session_id


def parse_root(value: str) -> str:
    """Normalise SPOOL_ROOT, rejecting empty values, '..' and '//'."""
    if not isinstance(value, str):
        raise TypeError("must be a string")
    root = value.strip().strip("/")
    if not root:
        raise ValueError("must not be empty")
    for segment in root.split("/"):
        if not is_valid_id(segment):
            raise ValueError(f"invalid segment {segment!r}")
    return root


def is_loopback_host(host: str) -> bool:
    """Return True if host refers to a loopback address (localhost, 127.0.0.0/8, ::1)."""
    cleaned = host.strip()
    if cleaned.startswith("[") and cleaned.endswith("]"):
        cleaned = cleaned[1:-1]
    if cleaned.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(cleaned).is_loopback
    except ValueError:
        return False


def new_ulid() -> str:
    """Generate a 26-char uppercase Crockford Base32 ULID."""
    ms = int(time.time() * 1000) & ((1 << 48) - 1)
    rand = int.from_bytes(os.urandom(10), "big")
    ts_chars = [CROCKFORD[(ms >> shift) & 0x1F] for shift in range(45, -1, -5)]
    rand_chars = [CROCKFORD[(rand >> shift) & 0x1F] for shift in range(75, -1, -5)]
    return "".join(ts_chars + rand_chars)


def _utc_now() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def _rand_base32(length: int = 4) -> str:
    return "".join(secrets.choice(CROCKFORD) for _ in range(length)).lower()


def _slugify(title: str, max_len: int = 48) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    slug = slug[:max_len].strip("-")
    return slug or "req"


def split_frontmatter(md: str) -> tuple[dict[str, Any] | None, str]:
    """Split leading YAML frontmatter from a markdown document."""
    if md.startswith("---\r\n"):
        rest = md[5:]
    elif md.startswith("---\n"):
        rest = md[4:]
    else:
        return None, md

    if rest.startswith("---\r\n"):
        return {}, rest[5:]
    if rest.startswith("---\n"):
        return {}, rest[4:]
    if rest == "---":
        return {}, ""

    match = re.search(r"\r?\n---(?:\r?\n|$)", rest)
    if not match:
        return None, md
    raw_yaml = rest[: match.start()]
    body = rest[match.end() :]
    try:
        parsed = yaml.safe_load(raw_yaml)
    except yaml.YAMLError:
        return None, md
    return (parsed if isinstance(parsed, dict) else None), body


def format_frontmatter(fields: Sequence[tuple[str, Any]]) -> str:
    """Render YAML frontmatter with JSON-encoded values so IDs and digests remain strings."""
    lines = ["---"]
    for key, val in fields:
        lines.append(f"{key}: {json.dumps(val, ensure_ascii=False)}")
    lines.append("---")
    lines.append("")
    return "\n".join(lines)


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


def _opt_str(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _str_tuple(value: Any) -> tuple[str, ...]:
    if not isinstance(value, list):
        return ()
    return tuple(item for item in value if isinstance(item, str))


# ---------------------------------------------------------------------------
# Spool HTTP client
# ---------------------------------------------------------------------------


class SpoolClient:
    """Async HTTP client for a spool server rooted at `root`."""

    def __init__(
        self,
        base_url: str,
        token: str,
        root: str = "omh",
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.root = parse_root(root)
        self._headers = {"Authorization": f"Bearer {token}"}
        self._http_client = http_client

    def key(self, project: str, rel: str) -> str:
        """Build a full spool key `{root}/{project}/{rel}`."""
        validate_id(project, "project")
        rel = rel.lstrip("/")
        return f"{self.root}/{project}/{rel}" if rel else f"{self.root}/{project}"

    def _obj_url(self, key: str) -> str:
        return f"{self.base_url}/o/{quote(key, safe='/')}"

    @staticmethod
    def describe_http_error(resp: httpx.Response, context: str) -> str:
        if resp.status_code in (401, 403):
            return (
                f"Spool permission error ({resp.status_code}) while {context}: "
                "token lacks permission."
            )
        snippet = " ".join(resp.text.strip().split())[:200]
        detail = f": {snippet}" if snippet else ""
        return f"Spool error ({resp.status_code}) while {context}{detail}"

    async def _request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        if self._http_client is not None:
            return await self._http_client.request(method, url, **kwargs)
        async with httpx.AsyncClient(timeout=HTTP_TIMEOUT) as client:
            return await client.request(method, url, **kwargs)

    async def put_if_absent(self, key: str, content: str) -> httpx.Response:
        return await self._request(
            "PUT",
            self._obj_url(key),
            headers={**self._headers, "If-None-Match": "*"},
            content=content.encode("utf-8"),
        )

    async def put_if_match(self, key: str, content: str, etag: str) -> httpx.Response:
        return await self._request(
            "PUT",
            self._obj_url(key),
            headers={**self._headers, "If-Match": etag},
            content=content.encode("utf-8"),
        )

    async def get_object(self, key: str) -> httpx.Response:
        return await self._request("GET", self._obj_url(key), headers=self._headers)

    async def head_object(self, key: str) -> httpx.Response:
        return await self._request("HEAD", self._obj_url(key), headers=self._headers)

    async def list_prefix(self, prefix: str) -> httpx.Response:
        return await self._request(
            "GET",
            f"{self.base_url}/o",
            params={"prefix": prefix},
            headers=self._headers,
        )


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


async def _read_status_frontmatter(
    spool: SpoolClient, project: str
) -> tuple[bool, dict[str, Any]]:
    """Read `{root}/{project}/status.md` frontmatter. Returns (present, fm_dict)."""
    status_key = spool.key(project, "status.md")
    try:
        resp = await spool.get_object(status_key)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if resp.status_code == 404:
        return False, {}
    if resp.status_code != 200:
        raise SpoolError(spool.describe_http_error(resp, f"reading {status_key}"))
    fm, _ = split_frontmatter(resp.text)
    if fm is None:
        raise SpoolError(f"Corrupt or missing frontmatter in {status_key}")
    return True, fm


async def _list_request_ids(spool: SpoolClient, project: str) -> list[str]:
    """List sorted valid request IDs under `{root}/{project}/requests/`."""
    req_prefix = spool.key(project, "requests/")
    try:
        resp = await spool.list_prefix(req_prefix)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if resp.status_code != 200:
        raise SpoolError(spool.describe_http_error(resp, f"listing {req_prefix}"))
    try:
        payload = resp.json()
    except ValueError as exc:
        raise SpoolError(f"Invalid JSON while listing {req_prefix}: {exc}") from exc
    if not isinstance(payload, list):
        raise SpoolError(f"Unexpected list payload while listing {req_prefix}")

    ids: set[str] = set()
    for item in payload:
        if not isinstance(item, dict):
            continue
        key = item.get("key")
        if not isinstance(key, str):
            continue
        if key.startswith(req_prefix) and key.endswith(".md"):
            req_id = key[len(req_prefix) : -3]
            if is_valid_id(req_id):
                ids.add(req_id)
    return sorted(ids)


def _extract_status_requests(status_fm: dict[str, Any], status_key: str) -> dict[str, Any]:
    raw = status_fm.get("requests")
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise SpoolError(f"Invalid 'requests' map in {status_key}")
    return raw


def _request_state_from_entry(entry: Any) -> str:
    if isinstance(entry, dict) and isinstance(entry.get("state"), str):
        return entry["state"]
    return "unplanned"


# ---------------------------------------------------------------------------
# Public operations
# ---------------------------------------------------------------------------


async def request_add(
    spool: SpoolClient,
    project: str,
    title: str,
    body: str,
    session_id: str,
    *,
    request_id: str | None = None,
) -> RequestCreated:
    """Create a new request markdown document at `{root}/{project}/requests/{id}.md`."""
    validate_id(project, "project")
    validate_session_id(session_id)
    clean_title = " ".join(title.split())
    if not clean_title:
        raise ValidationError("title must not be empty")

    body_text = body.rstrip()
    content = f"# {clean_title}\n\n{body_text}\n" if body_text else f"# {clean_title}\n"

    if request_id is not None:
        validate_id(request_id, "request id")
        key = spool.key(project, f"requests/{request_id}.md")
        try:
            resp = await spool.put_if_absent(key, content)
        except httpx.HTTPError as exc:
            raise SpoolError(f"Failed to reach spool: {exc}") from exc
        if resp.status_code in (200, 201):
            return RequestCreated(
                project=project, request_id=request_id, key=key, title=clean_title
            )
        if resp.status_code == 412:
            raise ConflictError(f"Request {request_id!r} already exists at {key}")
        raise SpoolError(spool.describe_http_error(resp, f"writing {key}"))

    slug = _slugify(clean_title)
    last_resp: httpx.Response | None = None
    last_key = ""
    for _ in range(_MAX_AUTO_ID_RETRIES):
        req_id = f"{slug}-{_rand_base32(4)}"
        key = spool.key(project, f"requests/{req_id}.md")
        last_key = key
        try:
            resp = await spool.put_if_absent(key, content)
        except httpx.HTTPError as exc:
            raise SpoolError(f"Failed to reach spool: {exc}") from exc
        if resp.status_code in (200, 201):
            return RequestCreated(
                project=project, request_id=req_id, key=key, title=clean_title
            )
        if resp.status_code == 412:
            last_resp = resp
            continue
        raise SpoolError(spool.describe_http_error(resp, f"writing {key}"))

    assert last_resp is not None
    raise ConflictError(
        f"Could not allocate a unique request ID after {_MAX_AUTO_ID_RETRIES} attempts (last: {last_key})"
    )


async def request_list(
    spool: SpoolClient,
    project: str,
    session_id: str,
) -> RequestListResult:
    """List valid requests under `{root}/{project}/requests/` with their titles and states."""
    validate_id(project, "project")
    validate_session_id(session_id)

    req_ids = await _list_request_ids(spool, project)
    _, status_fm = await _read_status_frontmatter(spool, project)
    status_requests = _extract_status_requests(status_fm, spool.key(project, "status.md"))

    shown_ids = req_ids[:MAX_LIST_ITEMS]
    items: list[RequestSummary] = []
    for req_id in shown_ids:
        key = spool.key(project, f"requests/{req_id}.md")
        try:
            resp = await spool.get_object(key)
        except httpx.HTTPError as exc:
            raise SpoolError(f"Failed to reach spool: {exc}") from exc
        if resp.status_code == 404:
            continue
        if resp.status_code != 200:
            raise SpoolError(spool.describe_http_error(resp, f"reading {key}"))
        title = _first_heading(resp.text)
        state = _request_state_from_entry(status_requests.get(req_id))
        items.append(RequestSummary(request_id=req_id, title=title, state=state))

    return RequestListResult(
        project=project,
        items=tuple(items),
        total=len(req_ids),
        truncated=len(req_ids) > MAX_LIST_ITEMS,
    )


async def unplanned_requests(spool: SpoolClient, project: str) -> list[str]:
    """Compute sorted unplanned request IDs from `requests/*.md` and `status.md` `requests`."""
    validate_id(project, "project")
    req_ids = await _list_request_ids(spool, project)
    _, status_fm = await _read_status_frontmatter(spool, project)
    status_requests = _extract_status_requests(status_fm, spool.key(project, "status.md"))

    unplanned: list[str] = []
    for req_id in req_ids:
        state = _request_state_from_entry(status_requests.get(req_id))
        if state == "unplanned":
            unplanned.append(req_id)
    return unplanned


async def plan_submit(
    spool: SpoolClient,
    project: str,
    session_id: str,
    requests: list[str] | None = None,
) -> PlanSubmitted:
    """File a `triage` intent for the given requests, or all unplanned requests when None.

    Passing an empty list `[]` raises ValidationError (S7). Duplicate IDs are de-duplicated
    preserving order.
    """
    validate_id(project, "project")
    validate_session_id(session_id)

    if requests is None:
        selected = await unplanned_requests(spool, project)
        if not selected:
            raise NotFoundError(f"No unplanned requests in project {project!r}.")
    else:
        if len(requests) == 0:
            raise ValidationError(
                "requests must not be empty; omit requests to plan all unplanned requests."
            )
        deduped: list[str] = []
        seen: set[str] = set()
        for req_id in requests:
            validate_id(req_id, "request id")
            if req_id not in seen:
                seen.add(req_id)
                deduped.append(req_id)

        missing: list[str] = []
        for req_id in deduped:
            req_key = spool.key(project, f"requests/{req_id}.md")
            try:
                resp = await spool.head_object(req_key)
            except httpx.HTTPError as exc:
                raise SpoolError(f"Failed to reach spool: {exc}") from exc
            if resp.status_code == 404:
                missing.append(req_id)
            elif resp.status_code != 200:
                raise SpoolError(spool.describe_http_error(resp, f"checking {req_key}"))
        if missing:
            raise NotFoundError(
                f"Cannot submit plan: unknown request(s): {', '.join(missing)}"
            )
        selected = deduped

    ulid = new_ulid()
    intent_key = spool.key(project, f"intent/{ulid}.md")
    content = format_frontmatter(
        [
            ("kind", "triage"),
            ("requests", list(selected)),
            ("requester_session", session_id),
        ]
    )
    try:
        resp = await spool.put_if_absent(intent_key, content)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if resp.status_code not in (200, 201):
        raise SpoolError(spool.describe_http_error(resp, f"writing {intent_key}"))

    return PlanSubmitted(
        project=project,
        submission_id=ulid,
        intent_key=intent_key,
        requests=tuple(selected),
    )


async def project_status(
    spool: SpoolClient,
    project: str,
    session_id: str,
) -> ProjectStatus:
    """Read project requests, submissions, and mirrored drafts (never bridge-internal `runs`).

    Checks every spool response status and raises SpoolError on non-200 or corrupt documents (S15).
    """
    validate_id(project, "project")
    validate_session_id(session_id)

    req_ids = await _list_request_ids(spool, project)
    status_key = spool.key(project, "status.md")
    status_present, status_fm = await _read_status_frontmatter(spool, project)

    status_requests = _extract_status_requests(status_fm, status_key)
    raw_submissions = status_fm.get("submissions")
    if raw_submissions is not None and not isinstance(raw_submissions, dict):
        raise SpoolError(f"Invalid 'submissions' map in {status_key}")
    submissions_map = raw_submissions or {}

    all_req_ids = sorted(
        set(req_ids)
        | {k for k in status_requests if isinstance(k, str) and is_valid_id(k)}
    )
    req_infos: list[RequestStateInfo] = []
    unplanned: list[str] = []
    for req_id in all_req_ids:
        entry = status_requests.get(req_id)
        if isinstance(entry, dict):
            state = _request_state_from_entry(entry)
            info = RequestStateInfo(
                request_id=req_id,
                state=state,
                submission=_opt_str(entry.get("submission")),
                run=_opt_str(entry.get("run")),
                reason=_opt_str(entry.get("reason")),
                updated_at=_opt_str(entry.get("updated_at")),
            )
        else:
            state = "unplanned"
            info = RequestStateInfo(
                request_id=req_id,
                state=state,
                submission=None,
                run=None,
                reason=None,
                updated_at=None,
            )
        req_infos.append(info)
        if state == "unplanned" and req_id in req_ids:
            unplanned.append(req_id)

    sub_infos: list[SubmissionInfo] = []
    for sub_id in sorted(k for k in submissions_map if isinstance(k, str)):
        entry = submissions_map[sub_id]
        if not isinstance(entry, dict):
            raise SpoolError(f"Invalid submission entry {sub_id!r} in {status_key}")
        sub_state = entry.get("state")
        if not isinstance(sub_state, str):
            raise SpoolError(
                f"Invalid submission state for {sub_id!r} in {status_key}"
            )
        sub_infos.append(
            SubmissionInfo(
                submission_id=sub_id,
                state=sub_state,
                requests=_str_tuple(entry.get("requests")),
                uncovered=_str_tuple(entry.get("uncovered")),
                reason=_opt_str(entry.get("reason")),
                started_at=_opt_str(entry.get("started_at")),
                updated_at=_opt_str(entry.get("updated_at")),
            )
        )

    drafts_prefix = spool.key(project, "drafts/")
    try:
        drafts_resp = await spool.list_prefix(drafts_prefix)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if drafts_resp.status_code != 200:
        raise SpoolError(
            spool.describe_http_error(drafts_resp, f"listing {drafts_prefix}")
        )
    try:
        drafts_payload = drafts_resp.json()
    except ValueError as exc:
        raise SpoolError(
            f"Invalid JSON while listing {drafts_prefix}: {exc}"
        ) from exc
    if not isinstance(drafts_payload, list):
        raise SpoolError(f"Unexpected list payload while listing {drafts_prefix}")

    draft_keys: list[tuple[str, str]] = []
    for item in drafts_payload:
        if not isinstance(item, dict):
            continue
        dk = item.get("key")
        if not isinstance(dk, str):
            continue
        if dk.startswith(drafts_prefix) and dk.endswith(".md"):
            stem = dk[len(drafts_prefix) : -3]
            if is_valid_id(stem):
                draft_keys.append((stem, dk))
    draft_keys.sort()

    draft_infos: list[DraftInfo] = []
    for stem, dk in draft_keys[:MAX_LIST_ITEMS]:
        try:
            dr = await spool.get_object(dk)
        except httpx.HTTPError as exc:
            raise SpoolError(f"Failed to reach spool: {exc}") from exc
        if dr.status_code == 404:
            continue
        if dr.status_code != 200:
            raise SpoolError(spool.describe_http_error(dr, f"reading {dk}"))
        dfm, dbody = split_frontmatter(dr.text)
        if dfm is None:
            raise SpoolError(f"Corrupt or missing frontmatter in {dk}")
        raw_run = dfm.get("run")
        run_id = raw_run if isinstance(raw_run, str) and is_valid_id(raw_run) else stem
        raw_digest = dfm.get("digest")
        if not is_valid_digest(raw_digest):
            raise SpoolError(f"Draft at {dk} is missing a valid 8-char hex digest")
        draft_infos.append(
            DraftInfo(
                run=run_id,
                title=_first_heading(dbody),
                digest=raw_digest,
                covers=_str_tuple(dfm.get("covers")),
                submission=_opt_str(dfm.get("submission")),
                updated_at=_opt_str(dfm.get("updated_at")),
            )
        )

    return ProjectStatus(
        project=project,
        status_present=status_present,
        requests=tuple(req_infos),
        unplanned=tuple(unplanned),
        submissions=tuple(sub_infos),
        drafts=tuple(draft_infos),
    )


async def run_revise(
    spool: SpoolClient,
    project: str,
    run: str,
    feedback: str,
    session_id: str,
) -> ReviseFiled:
    """Write feedback for a run and file a `revise` intent."""
    validate_id(project, "project")
    validate_id(run, "run id")
    validate_session_id(session_id)
    if not isinstance(feedback, str) or not feedback.strip():
        raise ValidationError("feedback must not be empty")

    ulid = new_ulid()
    # Keep filename <= 80 chars so the bridge's feedback segment ID rule accepts it.
    fb_name = f"{run[:50]}-{ulid}.md"
    fb_key = spool.key(project, f"feedback/{fb_name}")
    fb_content = f"# Feedback on {run}\n\n{feedback.rstrip()}\n"
    try:
        fb_resp = await spool.put_if_absent(fb_key, fb_content)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if fb_resp.status_code not in (200, 201):
        raise SpoolError(spool.describe_http_error(fb_resp, f"writing {fb_key}"))

    intent_key = spool.key(project, f"intent/{ulid}.md")
    intent_content = format_frontmatter(
        [
            ("kind", "revise"),
            ("run", run),
            ("feedback", fb_key),
            ("requester_session", session_id),
        ]
    )
    try:
        resp = await spool.put_if_absent(intent_key, intent_content)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if resp.status_code not in (200, 201):
        raise SpoolError(spool.describe_http_error(resp, f"writing {intent_key}"))

    return ReviseFiled(
        project=project,
        run=run,
        intent_id=ulid,
        intent_key=intent_key,
        feedback_key=fb_key,
    )


async def run_approve(
    spool: SpoolClient,
    project: str,
    run: str,
    digest: str,
    session_id: str,
) -> ApproveFiled:
    """Verify the mirrored draft digest and file an `approve` intent."""
    validate_id(project, "project")
    validate_id(run, "run id")
    validate_digest(digest)
    validate_session_id(session_id)

    draft_key = spool.key(project, f"drafts/{run}.md")
    try:
        draft_resp = await spool.get_object(draft_key)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if draft_resp.status_code == 404:
        raise NotFoundError(f"Draft not found at {draft_key}")
    if draft_resp.status_code != 200:
        raise SpoolError(spool.describe_http_error(draft_resp, f"reading {draft_key}"))

    fm, _ = split_frontmatter(draft_resp.text)
    if fm is None:
        raise SpoolError(f"Corrupt or missing frontmatter in {draft_key}")
    draft_digest = fm.get("digest")
    if not is_valid_digest(draft_digest):
        raise SpoolError(f"Draft at {draft_key} is missing a valid 8-char hex digest")
    if draft_digest != digest:
        raise ConflictError(
            f"Draft changed since you read it: expected digest {digest}, current is {draft_digest}."
        )

    ulid = new_ulid()
    intent_key = spool.key(project, f"intent/{ulid}.md")
    intent_content = format_frontmatter(
        [
            ("kind", "approve"),
            ("run", run),
            ("digest", draft_digest),
            ("requester_session", session_id),
        ]
    )
    try:
        resp = await spool.put_if_absent(intent_key, intent_content)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if resp.status_code not in (200, 201):
        raise SpoolError(spool.describe_http_error(resp, f"writing {intent_key}"))

    return ApproveFiled(
        project=project,
        run=run,
        digest=draft_digest,
        intent_id=ulid,
        intent_key=intent_key,
        message=f"Filed approval request for run '{run}' (digest {draft_digest}) at {intent_key}.",
    )


async def run_cancel(
    spool: SpoolClient,
    project: str,
    run: str,
    session_id: str,
) -> CancelFiled:
    """File a `cancel` intent for an unapproved draft run.

    Refuses if `status.md` records the run in a non-cancellable state.
    """
    validate_id(project, "project")
    validate_id(run, "run id")
    validate_session_id(session_id)

    _, status_fm = await _read_status_frontmatter(spool, project)
    raw_runs = status_fm.get("runs")
    if isinstance(raw_runs, dict):
        run_entry = raw_runs.get(run)
        if isinstance(run_entry, dict):
            state = run_entry.get("state")
            if isinstance(state, str) and state not in CANCELLABLE_RUN_STATES:
                raise ConflictError(
                    f"Cannot cancel run {run!r}: run is in state {state!r} "
                    "(only unapproved drafts can be cancelled)."
                )

    ulid = new_ulid()
    intent_key = spool.key(project, f"intent/{ulid}.md")
    intent_content = format_frontmatter(
        [
            ("kind", "cancel"),
            ("run", run),
            ("requester_session", session_id),
        ]
    )
    try:
        resp = await spool.put_if_absent(intent_key, intent_content)
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc
    if resp.status_code not in (200, 201):
        raise SpoolError(spool.describe_http_error(resp, f"writing {intent_key}"))

    return CancelFiled(
        project=project,
        run=run,
        intent_id=ulid,
        intent_key=intent_key,
    )


async def project_register(
    spool: SpoolClient,
    project: str,
    session_id: str,
    *,
    force_recheck: bool = False,
) -> ProjectRegistered:
    """Create or CAS-update `{root}/{project}/project.md` to `state: pending`.

    If `project.md` already exists with `state: ok` (and `force_recheck` is False),
    returns it without rewriting. If `state: error` (or `force_recheck` is True),
    CAS-updates it back to `pending` so the bridge validates it again.
    """
    validate_id(project, "project")
    validate_session_id(session_id)

    key = spool.key(project, "project.md")

    def _pending_doc() -> str:
        return format_frontmatter(
            [
                ("name", project),
                ("requested_by", session_id),
                ("state", "pending"),
                ("error", None),
                ("repo", None),
                ("updated_at", _utc_now()),
            ]
        )

    try:
        resp = await spool.put_if_absent(key, _pending_doc())
    except httpx.HTTPError as exc:
        raise SpoolError(f"Failed to reach spool: {exc}") from exc

    if resp.status_code in (200, 201):
        return ProjectRegistered(
            project=project, key=key, state="pending", repo=None, created=True
        )
    if resp.status_code != 412:
        raise SpoolError(spool.describe_http_error(resp, f"writing {key}"))

    for _ in range(_MAX_CAS_RETRIES):
        try:
            cur = await spool.get_object(key)
        except httpx.HTTPError as exc:
            raise SpoolError(f"Failed to reach spool: {exc}") from exc

        if cur.status_code == 404:
            try:
                retry = await spool.put_if_absent(key, _pending_doc())
            except httpx.HTTPError as exc:
                raise SpoolError(f"Failed to reach spool: {exc}") from exc
            if retry.status_code in (200, 201):
                return ProjectRegistered(
                    project=project, key=key, state="pending", repo=None, created=True
                )
            if retry.status_code == 412:
                continue
            raise SpoolError(spool.describe_http_error(retry, f"writing {key}"))

        if cur.status_code != 200:
            raise SpoolError(spool.describe_http_error(cur, f"reading {key}"))

        fm, _ = split_frontmatter(cur.text)
        cur_state = fm.get("state") if isinstance(fm, dict) else None
        if cur_state == "ok" and not force_recheck:
            repo = _opt_str(fm.get("repo")) if isinstance(fm, dict) else None
            return ProjectRegistered(
                project=project, key=key, state="ok", repo=repo, created=False
            )
        if cur_state == "pending" and not force_recheck:
            return ProjectRegistered(
                project=project, key=key, state="pending", repo=None, created=False
            )

        etag = cur.headers.get("etag")
        if not etag:
            raise SpoolError(f"Missing ETag header while reading {key}")

        try:
            put = await spool.put_if_match(key, _pending_doc(), etag)
        except httpx.HTTPError as exc:
            raise SpoolError(f"Failed to reach spool: {exc}") from exc
        if put.status_code in (200, 201):
            return ProjectRegistered(
                project=project, key=key, state="pending", repo=None, created=False
            )
        if put.status_code == 412:
            continue
        raise SpoolError(spool.describe_http_error(put, f"updating {key}"))

    raise ConflictError(
        f"Failed to update {key} after {_MAX_CAS_RETRIES} CAS conflicts"
    )
