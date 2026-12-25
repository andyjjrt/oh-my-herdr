"""Thin MCP HTTP server exposing the 5 model-facing scribe tools for bridge v2.

Exposes only:
  - request_add
  - request_list
  - plan_submit
  - project_status
  - run_revise

`run_approve`, `run_cancel`, and `project_register` are intentionally NOT exposed to
the model; Discord buttons and `/settings` call `scribe_ops` directly.
"""

from __future__ import annotations

import hmac
from typing import Any, Final

import uvicorn
from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent, ToolAnnotations

from omh_discord import scribe_ops as ops
from omh_discord.bindings import Bindings
from omh_discord.scribe_ops import (
    PlanSubmitted,
    ProjectStatus,
    RequestCreated,
    RequestListResult,
    ReviseFiled,
    ScribeError,
    SpoolClient,
    is_loopback_host,
)

EXPOSED_TOOLS: Final = frozenset(
    {"request_add", "request_list", "plan_submit", "project_status", "run_revise"}
)

READ_ONLY: Final = ToolAnnotations(
    readOnlyHint=True, destructiveHint=False, idempotentHint=True
)
WRITES: Final = ToolAnnotations(
    readOnlyHint=False, destructiveHint=False, idempotentHint=False
)


def _ok(text: str) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=text)], isError=False)


def _err(text: str) -> CallToolResult:
    return CallToolResult(content=[TextContent(type="text", text=text)], isError=True)


# ---------------------------------------------------------------------------
# Dataclass -> text formatters
# ---------------------------------------------------------------------------


def format_request_created(res: RequestCreated) -> str:
    return f"Created request '{res.request_id}' at {res.key}"


def format_request_list(res: RequestListResult) -> str:
    if not res.items:
        return "No requests found."
    lines = [f"- {item.request_id} [{item.state}]: {item.title}" for item in res.items]
    if res.truncated:
        lines.append(f"... and {res.total - len(res.items)} more")
    return "\n".join(lines)


def format_plan_submitted(res: PlanSubmitted) -> str:
    shown = ", ".join(res.requests[:10])
    if len(res.requests) > 10:
        shown += f", …and {len(res.requests) - 10} more"
    return (
        f"Submitted plan '{res.submission_id}' ({len(res.requests)} request(s)) "
        f"via {res.intent_key}: {shown}"
    )


def format_project_status(res: ProjectStatus) -> str:
    out = [f"Project: {res.project}"]
    if not res.status_present and not res.requests and not res.drafts:
        out.append("Status: project not picked up by the bridge yet.")
        return "\n".join(out)

    if res.requests:
        out.append("Requests:")
        for req in res.requests:
            extras: list[str] = []
            if req.run:
                extras.append(f"run={req.run}")
            if req.submission:
                extras.append(f"submission={req.submission}")
            if req.reason:
                extras.append(f"reason={req.reason}")
            suffix = f" ({', '.join(extras)})" if extras else ""
            out.append(f"  - {req.request_id}: {req.state}{suffix}")
    else:
        out.append("Requests: (none)")

    if res.submissions:
        out.append("Submissions:")
        for sub in res.submissions:
            extras = [f"requests={len(sub.requests)}"]
            if sub.uncovered:
                extras.append(f"uncovered={', '.join(sub.uncovered)}")
            if sub.reason:
                extras.append(f"reason={sub.reason}")
            out.append(f"  - {sub.submission_id}: {sub.state} ({', '.join(extras)})")
    else:
        out.append("Submissions: (none)")

    if res.drafts:
        out.append("Drafts:")
        for draft in res.drafts:
            covers = ", ".join(draft.covers) if draft.covers else "none"
            out.append(
                f"  - {draft.run}: {draft.title} [digest={draft.digest}, covers={covers}]"
            )
    else:
        out.append("Drafts: (none)")

    return "\n".join(out)


def format_revise_filed(res: ReviseFiled) -> str:
    return (
        f"Filed revise intent for run '{res.run}' at {res.intent_key} "
        f"(feedback: {res.feedback_key})"
    )


# ---------------------------------------------------------------------------
# Auth middleware & listen validation
# ---------------------------------------------------------------------------


class BearerAuthMiddleware:
    """ASGI middleware enforcing Authorization: Bearer <token> on HTTP requests."""

    def __init__(self, app: Any, token: str) -> None:
        self.app = app
        self.expected = f"Bearer {token}".encode()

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


def validate_listen_config(host: str, port: int, token: str | None) -> None:
    """Validate listen host/port and require a bearer token on non-loopback hosts."""
    if not isinstance(port, int) or isinstance(port, bool) or not (1 <= port <= 65535):
        raise ValueError(f"invalid SCRIBE_PORT: {port!r}")
    cleaned_host = host.strip()
    if not cleaned_host:
        raise ValueError("SCRIBE_HOST must not be empty")
    if not token and not is_loopback_host(cleaned_host):
        raise ValueError(
            f"SCRIBE_TOKEN is required when listening on non-loopback host {cleaned_host!r}"
        )


# ---------------------------------------------------------------------------
# Server builders
# ---------------------------------------------------------------------------


def build_mcp(
    spool: SpoolClient,
    bindings: Bindings,
    *,
    host: str = "127.0.0.1",
    port: int = 8790,
) -> FastMCP:
    """Build the FastMCP instance exposing the five model-facing scribe tools."""
    mcp = FastMCP(
        "scribe",
        host=host,
        port=port,
        streamable_http_path="/mcp",
        log_level="WARNING",
    )

    def _require_bound_ok(project: str) -> str | None:
        if not bindings.is_ok(project):
            return f"Project {project!r} is not bound and active."
        return None

    @mcp.tool(name="request_add", annotations=WRITES)
    async def request_add(
        title: str,
        body: str,
        session_id: str,
        project: str,
        id: str | None = None,
    ) -> CallToolResult:
        """Create a new omh request document in spool."""
        if err := _require_bound_ok(project):
            return _err(err)
        try:
            res = await ops.request_add(
                spool, project, title, body, session_id, request_id=id
            )
        except ScribeError as exc:
            return _err(str(exc))
        return _ok(format_request_created(res))

    @mcp.tool(name="request_list", annotations=READ_ONLY)
    async def request_list(session_id: str, project: str) -> CallToolResult:
        """List omh requests stored in spool with their states and titles."""
        if err := _require_bound_ok(project):
            return _err(err)
        try:
            res = await ops.request_list(spool, project, session_id)
        except ScribeError as exc:
            return _err(str(exc))
        return _ok(format_request_list(res))

    @mcp.tool(name="plan_submit", annotations=WRITES)
    async def plan_submit(
        session_id: str,
        project: str,
        requests: list[str] | None = None,
    ) -> CallToolResult:
        """File a triage intent for the given request IDs, or all unplanned requests when omitted."""
        if err := _require_bound_ok(project):
            return _err(err)
        try:
            res = await ops.plan_submit(spool, project, session_id, requests=requests)
        except ScribeError as exc:
            return _err(str(exc))
        return _ok(format_plan_submitted(res))

    @mcp.tool(name="project_status", annotations=READ_ONLY)
    async def project_status(session_id: str, project: str) -> CallToolResult:
        """Summarise a project's requests, submissions, and mirrored drafts."""
        if err := _require_bound_ok(project):
            return _err(err)
        try:
            res = await ops.project_status(spool, project, session_id)
        except ScribeError as exc:
            return _err(str(exc))
        return _ok(format_project_status(res))

    @mcp.tool(name="run_revise", annotations=WRITES)
    async def run_revise(
        run: str,
        feedback: str,
        session_id: str,
        project: str,
    ) -> CallToolResult:
        """Write feedback for an unapproved draft run and file a revise intent."""
        if err := _require_bound_ok(project):
            return _err(err)
        try:
            res = await ops.run_revise(spool, project, run, feedback, session_id)
        except ScribeError as exc:
            return _err(str(exc))
        return _ok(format_revise_filed(res))

    return mcp


def build_http_app(
    spool: SpoolClient,
    bindings: Bindings,
    *,
    host: str = "127.0.0.1",
    port: int = 8790,
    token: str | None = None,
) -> Any:
    """Build the ASGI app for `/mcp`, enforcing bearer auth and non-loopback token rules."""
    validate_listen_config(host, port, token)
    mcp = build_mcp(spool, bindings, host=host, port=port)
    app: Any = mcp.streamable_http_app()
    if token:
        app = BearerAuthMiddleware(app, token)
    return app


def create_uvicorn_server(
    spool: SpoolClient,
    bindings: Bindings,
    *,
    host: str = "127.0.0.1",
    port: int = 8790,
    token: str | None = None,
    install_signal_handlers: bool = False,
) -> uvicorn.Server:
    """Create a uvicorn.Server ready to run in an existing asyncio event loop."""
    app = build_http_app(spool, bindings, host=host, port=port, token=token)
    config = uvicorn.Config(app, host=host, port=port, log_level="warning")
    server = uvicorn.Server(config)
    if not install_signal_handlers:
        server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    return server
