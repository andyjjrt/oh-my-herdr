"""Calls scribe's tools over MCP for the bot's buttons, so every intent is written by scribe."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import Any, Final

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

logger = logging.getLogger(__name__)

_TIMEOUT: Final = 30.0
# scribe's request_add answer: "Created request '<id>' at <key>".
_CREATED_RE: Final = re.compile(r"^Created request '([A-Za-z0-9._-]{1,80})' at ")
_OPENED_RE: Final = re.compile(r"^Opened batch '([A-Za-z0-9._-]{1,80})'")


@dataclass(frozen=True, slots=True)
class ToolAnswer:
    ok: bool
    text: str


def created_request_id(text: str | None) -> str | None:
    """The request ID in a successful request_add answer."""
    match = _CREATED_RE.match(text or "")
    return match.group(1) if match else None


def opened_batch_id(text: str | None) -> str | None:
    match = _OPENED_RE.match(text or "")
    return match.group(1) if match else None


class Scribe:
    def __init__(self, url: str, token: str | None) -> None:
        self._url = url
        self._headers = {"Authorization": f"Bearer {token}"} if token else {}

    async def call(self, tool: str, arguments: dict[str, Any]) -> ToolAnswer:
        """Call one tool. Connection failures come back as a failed answer, never raise."""
        try:
            async with httpx.AsyncClient(headers=self._headers, timeout=_TIMEOUT) as http:
                async with streamable_http_client(self._url, http_client=http) as (read, write, _):
                    async with ClientSession(read, write) as session:
                        await session.initialize()
                        result = await session.call_tool(tool, arguments)
        except Exception as exc:  # noqa: BLE001 - an unreachable scribe is reported, not raised
            logger.warning("scribe %s failed: %s", tool, type(exc).__name__)
            return ToolAnswer(ok=False, text="The request service is not reachable right now.")
        text = "\n".join(
            part.text for part in result.content if getattr(part, "type", None) == "text"
        )
        return ToolAnswer(ok=not result.isError, text=text)
