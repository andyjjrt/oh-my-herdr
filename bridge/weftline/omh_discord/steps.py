"""What members see while the model uses tools.

Ported from andyjjrt/rosetta (rosetta/chat/steps.py) with the scribe tools. Every tool the
`discord` agent has in docker/weftline/weftline.yaml needs a label here (tests check it).
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Final

# Tool name in weftline.yaml to what it does. None: not worth showing.
TOOL_LABELS: Final[dict[str, str | None]] = {
    "scribe.request_add": "📝 Filing a request",
    "scribe.request_list": "📋 Listing requests",
    "scribe.batch_open": "📦 Opening a batch",
    "scribe.batch_status": "🔎 Checking the batch",
    "scribe.run_revise": "✏️ Asking for changes",
    "scribe.run_approve": "✅ Approving the plan",
    "scribe.batch_cancel": "🛑 Cancelling",
}
# The arguments that tell members what a step is about; the first one present is
# shown. Everything else stays hidden, above all the IDs that the bot fills in.
TOOL_DETAILS: Final[dict[str, tuple[str, ...]]] = {
    "scribe.request_add": ("title",),
    "scribe.batch_status": ("batch",),
    "scribe.run_revise": ("run",),
    "scribe.run_approve": ("run",),
    "scribe.batch_cancel": ("run", "batch"),
}
# What these change stays in the finished answer in full: approving starts a lead that writes code,
# and a quoted message could have talked the model into it, so the member must notice.
KEPT_DETAILS: Final[dict[str, tuple[str, ...]]] = {
    "scribe.run_approve": ("batch", "run", "digest"),
    "scribe.batch_cancel": ("batch", "run"),
}
_OTHER_TOOL: Final = "🔧 Using a tool"
_MAX_LINES: Final = 6
_DETAIL_LIMIT: Final = 80


@dataclass(slots=True)
class _Step:
    label: str
    ok: bool | None = None
    code: str | None = None
    kept: str | None = None


@dataclass(slots=True)
class Steps:
    """The tool calls of one run, as small grey lines."""

    _calls: dict[str, _Step] = field(default_factory=dict)

    def start(self, call_id: str, tool: str, arguments: Mapping[str, Any]) -> bool:
        """Return whether there is something new to show."""
        label = TOOL_LABELS.get(tool, _OTHER_TOOL)
        if label is None:
            return False
        details = [
            f"`{clean}`"
            for name in KEPT_DETAILS.get(tool, ())
            if (clean := _clean(arguments.get(name)))
        ]
        self._calls[call_id] = _Step(
            label + _detail(tool, arguments),
            kept=f"-# {label}: {' '.join(details)}" if details else None,
        )
        return True

    def finish(self, call_id: str, ok: bool, code: str | None = None) -> bool:
        step = self._calls.get(call_id)
        if step is None:
            return False
        step.ok = ok
        step.code = code
        return True

    def summary(self, seconds: float) -> str:
        """Return the lines for the finished answer, or nothing without tool calls."""
        count = len(self._calls)
        if count == 0:
            return ""
        line = f"-# 🔧 {count} tool call{'' if count == 1 else 's'}"
        failed = sum(step.ok is False for step in self._calls.values())
        if failed:
            line += f" ({failed} failed)"
        kept = [step.kept for step in self._calls.values() if step.ok and step.kept]
        return "\n".join([f"{line} · {_duration(seconds)}", *kept])

    def __str__(self) -> str:
        lines = []
        hidden = len(self._calls) - _MAX_LINES
        if hidden > 0:
            lines.append(f"-# +{hidden} earlier")
        for step in list(self._calls.values())[-_MAX_LINES:]:
            mark = {None: "…", True: " ✓", False: " ✗"}[step.ok]
            reason = f" {step.code.replace('_', ' ')}" if step.code else ""
            lines.append(f"-# {step.label}{mark}{reason}")
        return "\n".join(lines)


def _duration(seconds: float) -> str:
    if seconds < 9.95:
        return f"{seconds:.1f}s"
    minutes, rest = divmod(round(seconds), 60)
    return f"{minutes}m {rest}s" if minutes else f"{rest}s"


def _detail(tool: str, arguments: Mapping[str, Any]) -> str:
    """Return the argument worth showing as inline code, which Discord leaves as is."""
    for name in TOOL_DETAILS.get(tool, ()):
        clean = _clean(arguments.get(name))
        if len(clean) > _DETAIL_LIMIT:
            clean = f"{clean[: _DETAIL_LIMIT - 1]}…"
        if clean:
            return f": `{clean}`"
    return ""


def _clean(value: Any) -> str:
    """Make one line, without characters that end the code or reorder the text."""
    if not isinstance(value, str):
        return ""
    clean = "".join(c if c.isprintable() else " " for c in value)
    return " ".join(clean.replace("`", "'").split())
