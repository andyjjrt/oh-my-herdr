#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["mcp>=1.30,<2", "httpx", "pyyaml"]
# ///
"""Tests for weftline/scribe.py against a real spool server.

Run with:
    uv run weftline/tests/test_scribe.py
"""

from __future__ import annotations

import asyncio
import contextlib
import importlib.util
import os
import re
import socket
import tempfile
import unittest
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
import yaml
from mcp import ClientSession, types
from mcp.client.streamable_http import streamable_http_client

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIBE_SCRIPT = REPO_ROOT / "weftline" / "scribe.py"
SPOOL_REPO = REPO_ROOT.parent.parent / "spool"  # beside the oh-my-herdr checkout

CROCKFORD_RE = re.compile(r"^[0-7][0-9A-HJKMNP-TV-Z]{25}$")
ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
DIGEST_RE = re.compile(r"^[0-9a-f]{8}$")
ALLOWED_KINDS = {"triage", "revise", "approve", "cancel"}


def find_spool_binary() -> Path | None:
    for profile in ("debug", "release"):
        candidate = SPOOL_REPO / "target" / profile / "spool"
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    return None


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def async_test(timeout: float = 45) -> Callable:
    def decorate(fn: Callable) -> Callable:
        def wrapper(self: unittest.TestCase) -> None:
            async def run() -> None:
                await asyncio.wait_for(fn(self), timeout)

            try:
                asyncio.run(run())
            except TimeoutError:
                self.fail(f"{fn.__name__} timed out after {timeout}s")

        wrapper.__name__ = fn.__name__
        wrapper.__doc__ = fn.__doc__
        return wrapper

    return decorate


def result_text(result: types.CallToolResult) -> str:
    return "\n".join(
        item.text for item in result.content if getattr(item, "type", "") == "text"
    )


def is_valid_id(value: str) -> bool:
    return bool(ID_RE.fullmatch(value)) and value not in {".", ".."}


def is_valid_digest(value: str) -> bool:
    return bool(DIGEST_RE.fullmatch(value))


def is_valid_feedback_key(prefix: str, batch: str, feedback_key: str) -> bool:
    expected = f"{prefix}/batches/{batch}/feedback/" if prefix else f"batches/{batch}/feedback/"
    if not feedback_key.startswith(expected):
        return False
    rest = feedback_key[len(expected) :]
    if not rest or rest.startswith("/") or rest.endswith("/"):
        return False
    return all(is_valid_id(seg) for seg in rest.split("/"))


def split_frontmatter(md: str) -> tuple[dict[str, Any], str]:
    assert md.startswith("---\n"), f"missing leading frontmatter: {md!r}"
    rest = md[4:]
    match = re.search(r"\n---(?:\r?\n|$)", rest)
    assert match is not None, f"unclosed frontmatter: {md!r}"
    parsed = yaml.safe_load(rest[: match.start()])
    assert isinstance(parsed, dict), f"frontmatter is not a mapping: {parsed!r}"
    return parsed, rest[match.end() :]


def validate_intent_against_bridge_rules(
    key: str,
    md: str,
    *,
    prefix: str = "omh/omh",
    expected_batch: str,
    expected_session: str,
) -> dict[str, Any]:
    """Reimplements daemon/src/intent/parse.rs validation rules + ULID stem check."""
    intent_prefix = f"{prefix}/batches/{expected_batch}/intent/"
    assert key.startswith(intent_prefix) and key.endswith(".md"), f"unexpected intent key: {key}"
    stem = key[len(intent_prefix) : -3]
    assert CROCKFORD_RE.fullmatch(stem), f"intent filename stem is not a valid ULID: {stem!r}"
    assert is_valid_id(expected_batch), f"invalid batch id: {expected_batch!r}"

    fm, _ = split_frontmatter(md)
    assert fm.get("batch") == expected_batch, f"batch mismatch: {fm.get('batch')!r} != {expected_batch!r}"
    assert fm.get("requester_session") == expected_session, (
        f"requester_session mismatch: {fm.get('requester_session')!r} != {expected_session!r}"
    )

    kind = fm.get("kind")
    assert kind in ALLOWED_KINDS, f"kind {kind!r} not in whitelist {ALLOWED_KINDS}"

    if kind == "triage":
        reqs = fm.get("requests")
        assert isinstance(reqs, list) and len(reqs) > 0, f"triage requests invalid: {reqs!r}"
        for req in reqs:
            assert isinstance(req, str) and is_valid_id(req), f"invalid request id: {req!r}"
    elif kind == "revise":
        run = fm.get("run")
        fb = fm.get("feedback")
        assert isinstance(run, str) and is_valid_id(run), f"invalid run id: {run!r}"
        assert isinstance(fb, str) and is_valid_feedback_key(prefix, expected_batch, fb), (
            f"invalid feedback key: {fb!r}"
        )
    elif kind == "approve":
        run = fm.get("run")
        digest = fm.get("digest")
        assert isinstance(run, str) and is_valid_id(run), f"invalid run id: {run!r}"
        assert isinstance(digest, str) and is_valid_digest(digest), f"invalid digest: {digest!r}"
    elif kind == "cancel":
        if "run" in fm and fm["run"] is not None:
            assert isinstance(fm["run"], str) and is_valid_id(fm["run"]), f"invalid run id: {fm['run']!r}"
    return fm


class RunningSpool:
    def __init__(
        self,
        proc: asyncio.subprocess.Process,
        base_url: str,
        admin_token: str,
        weftline_token: str,
    ) -> None:
        self.proc = proc
        self.base_url = base_url
        self.admin_token = admin_token
        self.weftline_token = weftline_token

    async def put_admin(self, key: str, content: str) -> None:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.put(
                f"{self.base_url}/o/{quote(key, safe='/')}",
                headers={"Authorization": f"Bearer {self.admin_token}"},
                content=content.encode("utf-8"),
            )
            assert r.status_code in (200, 201), f"admin PUT {key} failed: {r.status_code} {r.text}"

    async def get_admin(self, key: str) -> str:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.get(
                f"{self.base_url}/o/{quote(key, safe='/')}",
                headers={"Authorization": f"Bearer {self.admin_token}"},
            )
            assert r.status_code == 200, f"admin GET {key} failed: {r.status_code} {r.text}"
            return r.text

    async def list_admin(self, prefix: str) -> list[str]:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.get(
                f"{self.base_url}/o",
                params={"prefix": prefix},
                headers={"Authorization": f"Bearer {self.admin_token}"},
            )
            assert r.status_code == 200, f"admin LIST {prefix} failed: {r.status_code} {r.text}"
            return [item["key"] for item in r.json()]

    async def stop(self) -> None:
        if self.proc.returncode is None:
            self.proc.terminate()
            try:
                await asyncio.wait_for(self.proc.wait(), 10)
            except TimeoutError:
                self.proc.kill()
                await self.proc.wait()


@contextlib.asynccontextmanager
async def start_spool(spool_bin: Path) -> AsyncIterator[RunningSpool]:
    port = free_port()
    admin_token = "test-admin-token-0123456789"
    weftline_token = "test-weftline-token-0123456789"

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        cfg = tmp_path / "spool.yaml"
        cfg.write_text(
            f"""data_dir: {tmp_path / "data"}
bind: 127.0.0.1:{port}
allowed_hosts:
  - localhost
  - 127.0.0.1
tokens:
  - name: admin
    token_env: TEST_SPOOL_ADMIN_TOKEN
    read: [""]
    write: [""]
  - name: weftline-omh
    token_env: TEST_SPOOL_WEFTLINE_TOKEN
    read: ["omh/"]
    write: ["omh/"]
""",
            encoding="utf-8",
        )
        env = os.environ.copy()
        env["TEST_SPOOL_ADMIN_TOKEN"] = admin_token
        env["TEST_SPOOL_WEFTLINE_TOKEN"] = weftline_token

        proc = await asyncio.create_subprocess_exec(
            str(spool_bin),
            "serve",
            "--config",
            str(cfg),
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        base_url = f"http://127.0.0.1:{port}"
        spool = RunningSpool(proc, base_url, admin_token, weftline_token)
        try:
            async with httpx.AsyncClient(timeout=2) as client:
                for _ in range(100):
                    if proc.returncode is not None:
                        out, err = await proc.communicate()
                        raise RuntimeError(
                            f"spool exited early ({proc.returncode}): {out.decode()} {err.decode()}"
                        )
                    try:
                        r = await client.get(f"{base_url}/healthz")
                        if r.status_code == 200:
                            break
                    except httpx.HTTPError:
                        pass
                    await asyncio.sleep(0.05)
                else:
                    raise RuntimeError("spool did not become healthy on /healthz")
            yield spool
        finally:
            await spool.stop()


class RunningScribe:
    def __init__(
        self,
        proc: asyncio.subprocess.Process,
        url: str,
        stderr_lines: list[str],
        stderr_task: asyncio.Task[None],
    ) -> None:
        self.proc = proc
        self.url = url
        self.stderr_lines = stderr_lines
        self._stderr_task = stderr_task

    async def stop(self) -> None:
        if self.proc.returncode is None:
            self.proc.terminate()
            try:
                await asyncio.wait_for(self.proc.wait(), 10)
            except TimeoutError:
                self.proc.kill()
                await self.proc.wait()
        with contextlib.suppress(asyncio.CancelledError, TimeoutError):
            await asyncio.wait_for(self._stderr_task, 5)


@contextlib.asynccontextmanager
async def start_scribe(
    spool_url: str,
    spool_token: str,
    *,
    root: str = "omh",
    scribe_token: str | None = None,
    projects: str = "omh",
) -> AsyncIterator[RunningScribe]:
    port = free_port()
    env = os.environ.copy()
    env["SPOOL_URL"] = spool_url
    env["SPOOL_WEFTLINE_TOKEN"] = spool_token
    env["SPOOL_ROOT"] = root
    env["SCRIBE_PROJECTS"] = projects
    env["SCRIBE_HOST"] = "127.0.0.1"
    env["SCRIBE_PORT"] = str(port)
    if scribe_token is not None:
        env["SCRIBE_TOKEN"] = scribe_token
    else:
        env.pop("SCRIBE_TOKEN", None)

    proc = await asyncio.create_subprocess_exec(
        "uv",
        "run",
        "--script",
        str(SCRIBE_SCRIPT),
        cwd=str(REPO_ROOT),
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stderr_lines: list[str] = []
    ready = asyncio.Event()

    async def read_stderr() -> None:
        assert proc.stderr is not None
        while True:
            raw = await proc.stderr.readline()
            if not raw:
                break
            line = raw.decode(errors="replace")
            stderr_lines.append(line)
            if f"http://127.0.0.1:{port}/mcp" in line:
                ready.set()

    stderr_task = asyncio.create_task(read_stderr())

    async def wait_ready() -> None:
        await ready.wait()
        while True:
            if proc.returncode is not None:
                raise RuntimeError(
                    f"scribe exited early ({proc.returncode}): {''.join(stderr_lines)}"
                )
            try:
                _r, writer = await asyncio.open_connection("127.0.0.1", port)
                writer.close()
                await writer.wait_closed()
                return
            except OSError:
                await asyncio.sleep(0.05)

    scribe = RunningScribe(proc, f"http://127.0.0.1:{port}/mcp", stderr_lines, stderr_task)
    try:
        await asyncio.wait_for(wait_ready(), 30)
        yield scribe
    finally:
        await scribe.stop()


async def run_scribe_to_exit(
    env_updates: dict[str, str | None], timeout: float = 20
) -> tuple[int, str]:
    env = os.environ.copy()
    env["SPOOL_URL"] = "http://127.0.0.1:1"
    env["SPOOL_WEFTLINE_TOKEN"] = "test-token"
    env["SCRIBE_PROJECTS"] = "omh"
    env.pop("SPOOL_ROOT", None)
    for key, value in env_updates.items():
        if value is None:
            env.pop(key, None)
        else:
            env[key] = value
    proc = await asyncio.create_subprocess_exec(
        "uv",
        "run",
        "--script",
        str(SCRIBE_SCRIPT),
        cwd=str(REPO_ROOT),
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await asyncio.wait_for(proc.communicate(), timeout)
    return proc.returncode, stderr.decode(errors="replace")


class ParseRootTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        spec = importlib.util.spec_from_file_location("scribe_under_test", SCRIBE_SCRIPT)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        cls.scribe = module

    def test_accepts_valid_roots(self) -> None:
        self.assertEqual(self.scribe.parse_root("omh"), "omh")
        self.assertEqual(self.scribe.parse_root("/omh/"), "omh")
        self.assertEqual(self.scribe.parse_root("a/b"), "a/b")
        self.assertEqual(self.scribe.parse_root(" omh "), "omh")

    def test_rejects_invalid_roots(self) -> None:
        for bad in ("", "/", "..", "a//b", "a/../b", "a/./b", "."):
            with self.subTest(root=bad):
                with self.assertRaises(ValueError):
                    self.scribe.parse_root(bad)


class ScribeStartupTests(unittest.TestCase):
    @async_test(30)
    async def test_missing_spool_token_exits_nonzero(self) -> None:
        env = os.environ.copy()
        env.pop("SPOOL_WEFTLINE_TOKEN", None)
        proc = await asyncio.create_subprocess_exec(
            "uv",
            "run",
            "--script",
            str(SCRIBE_SCRIPT),
            cwd=str(REPO_ROOT),
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await asyncio.wait_for(proc.communicate(), 20)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("SPOOL_WEFTLINE_TOKEN", stderr.decode(errors="replace"))

    @async_test(30)
    async def test_missing_scribe_projects_exits_nonzero(self) -> None:
        returncode, stderr = await run_scribe_to_exit({"SCRIBE_PROJECTS": None})
        self.assertNotEqual(returncode, 0)
        self.assertIn("SCRIBE_PROJECTS is required", stderr)

    @async_test(60)
    async def test_invalid_spool_root_exits_nonzero(self) -> None:
        for bad_root in ("", "/", "..", "a//b"):
            with self.subTest(root=bad_root):
                returncode, stderr = await run_scribe_to_exit({"SPOOL_ROOT": bad_root})
                self.assertNotEqual(returncode, 0)
                self.assertIn("invalid SPOOL_ROOT", stderr)


class ScribeIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.spool_bin = find_spool_binary()
        if cls.spool_bin is None:
            raise unittest.SkipTest(
                f"spool binary not found under {SPOOL_REPO}/target/{{debug,release}}/spool; "
                "run `cargo build -p spool` in ../../spool to enable integration tests"
            )

    @async_test(60)
    async def test_full_scribe_workflow_and_bridge_validation(self) -> None:
        assert self.spool_bin is not None
        session_id = "sess:test-42"

        async with (
            start_spool(self.spool_bin) as spool,
            start_scribe(spool.base_url, spool.weftline_token) as scribe,
            streamable_http_client(scribe.url) as (read, write, _),
            ClientSession(read, write) as session,
        ):
            await session.initialize()
            listed = await session.list_tools()
            tool_names = {t.name for t in listed.tools}
            self.assertEqual(
                tool_names,
                {
                    "request_add",
                    "request_list",
                    "batch_open",
                    "batch_status",
                    "run_revise",
                    "run_approve",
                    "batch_cancel",
                },
            )

            # 1. request_add: explicit id, default id, duplicate 412, and invalid ids
            r1 = await session.call_tool(
                "request_add",
                {
                    "title": "Add pagination to orders",
                    "body": "Support cursor-based pagination on GET /orders.",
                    "id": "req-pagination",
                    "session_id": session_id,
                },
            )
            self.assertFalse(r1.isError, result_text(r1))
            self.assertIn("omh/omh/requests/req-pagination.md", result_text(r1))

            req_doc = await spool.get_admin("omh/omh/requests/req-pagination.md")
            self.assertFalse(req_doc.startswith("---"))
            self.assertIn("# Add pagination to orders\n", req_doc)
            self.assertIn("Support cursor-based pagination on GET /orders.", req_doc)
            self.assertIn(f"<!-- requester_session: {session_id} -->", req_doc)

            # Duplicate caller-given id -> error reporting it exists
            dup = await session.call_tool(
                "request_add",
                {
                    "title": "Duplicate",
                    "body": "Should fail.",
                    "id": "req-pagination",
                    "session_id": session_id,
                },
            )
            self.assertTrue(dup.isError)
            self.assertIn("already exists", result_text(dup).lower())

            # Default generated id
            r2 = await session.call_tool(
                "request_add",
                {
                    "title": "Export CSV report!",
                    "body": "Allow exporting orders as CSV.",
                    "session_id": session_id,
                },
            )
            self.assertFalse(r2.isError, result_text(r2))
            m = re.search(r"omh/omh/requests/([a-z0-9-]+)\.md", result_text(r2))
            self.assertIsNotNone(m, result_text(r2))
            assert m is not None
            gen_id = m.group(1)
            self.assertTrue(gen_id.startswith("export-csv-report-"))
            self.assertTrue(is_valid_id(gen_id))

            # Invalid IDs refused before writing anything
            for bad_id in ("../escape", ".", "..", "has space", "a" * 81, "bad/slash"):
                bad = await session.call_tool(
                    "request_add",
                    {"title": "Bad", "body": "x", "id": bad_id, "session_id": session_id},
                )
                self.assertTrue(bad.isError, f"expected error for id={bad_id!r}")

            # 2. request_list
            rlist = await session.call_tool("request_list", {"session_id": session_id})
            self.assertFalse(rlist.isError, result_text(rlist))
            rlist_text = result_text(rlist)
            self.assertIn("req-pagination: Add pagination to orders", rlist_text)
            self.assertIn(f"{gen_id}: Export CSV report!", rlist_text)

            # 3. batch_open: refuses unknown requests, writes valid triage intent
            bad_open = await session.call_tool(
                "batch_open",
                {"requests": ["req-pagination", "no-such-req"], "batch": "b1", "session_id": session_id},
            )
            self.assertTrue(bad_open.isError)
            self.assertIn("no-such-req", result_text(bad_open))
            self.assertEqual(await spool.list_admin("omh/omh/batches/b1/intent/"), [])

            opened = await session.call_tool(
                "batch_open",
                {"requests": ["req-pagination", gen_id], "batch": "b1", "session_id": session_id},
            )
            self.assertFalse(opened.isError, result_text(opened))

            b1_intents = await spool.list_admin("omh/omh/batches/b1/intent/")
            self.assertEqual(len(b1_intents), 1)
            triage_fm = validate_intent_against_bridge_rules(
                b1_intents[0],
                await spool.get_admin(b1_intents[0]),
                prefix="omh/omh",
                expected_batch="b1",
                expected_session=session_id,
            )
            self.assertEqual(triage_fm["kind"], "triage")
            self.assertEqual(triage_fm["requests"], ["req-pagination", gen_id])

            # 4. batch_status before bridge picks up batch
            early_status = await session.call_tool(
                "batch_status", {"batch": "b1", "session_id": session_id}
            )
            self.assertFalse(early_status.isError)
            self.assertIn("not picked up by the bridge yet", result_text(early_status).lower())

            # Seed status.md, coverage.md, and drafts/20261219-orders.md as admin
            run_id = "20261219-orders"
            digest = "1a2b3c4d"
            await spool.put_admin(
                "omh/omh/batches/b1/status.md",
                f"""---
requests:
  - req-pagination
  - {gen_id}
runs:
  {run_id}:
    state: draft
    wave: 1
---

# Batch Status
""",
            )
            await spool.put_admin(
                f"omh/omh/batches/b1/drafts/{run_id}.md",
                f"""---
run: {run_id}
digest: {digest}
covers:
  - req-pagination
updated_at: "2026-12-19T12:00:00Z"
---
# Orders Pagination Plan

covers: req-pagination

Plan details here.
""",
            )
            await spool.put_admin(
                "omh/omh/batches/b1/coverage.md",
                f"""---
ok: false
---

# Coverage

| Request | Status | Detail |
| --- | --- | --- |
| req-pagination | draft | {run_id} |
| {gen_id} | uncovered |  |

## Errors

- request '{gen_id}' is covered by 0 drafts
""",
            )

            # 5. batch_status summarises seeded files
            st = await session.call_tool(
                "batch_status", {"batch": "b1", "session_id": session_id}
            )
            self.assertFalse(st.isError, result_text(st))
            st_text = result_text(st)
            self.assertIn("req-pagination", st_text)
            self.assertIn(f"{run_id}: draft", st_text)
            self.assertIn("Orders Pagination Plan", st_text)
            self.assertIn(f"digest={digest}", st_text)
            self.assertIn("ok=false", st_text)
            self.assertIn(f"request '{gen_id}' is covered by 0 drafts", st_text)

            # 6. run_revise writes feedback under same batch + revise intent
            rev = await session.call_tool(
                "run_revise",
                {
                    "batch": "b1",
                    "run": run_id,
                    "feedback": "Please also cover CSV export in this run.",
                    "session_id": session_id,
                },
            )
            self.assertFalse(rev.isError, result_text(rev))

            fb_keys = await spool.list_admin("omh/omh/batches/b1/feedback/")
            self.assertEqual(len(fb_keys), 1)
            self.assertIn("Please also cover CSV export", await spool.get_admin(fb_keys[0]))

            b1_intents = await spool.list_admin("omh/omh/batches/b1/intent/")
            self.assertEqual(len(b1_intents), 2)
            revise_key = [k for k in b1_intents if k not in {b1_intents[0]}][-1]
            # Validate all intents in batch b1 so far
            seen_kinds: list[str] = []
            for k in b1_intents:
                fm = validate_intent_against_bridge_rules(
                    k,
                    await spool.get_admin(k),
                    prefix="omh/omh",
                    expected_batch="b1",
                    expected_session=session_id,
                )
                seen_kinds.append(fm["kind"])
                if fm["kind"] == "revise":
                    self.assertEqual(fm["run"], run_id)
                    self.assertEqual(fm["feedback"], fb_keys[0])
            self.assertIn("revise", seen_kinds)
            _ = revise_key

            # 7. run_approve refuses mismatched digest, accepts matching/omitted digest
            bad_approve = await session.call_tool(
                "run_approve",
                {"batch": "b1", "run": run_id, "digest": "deadbeef", "session_id": session_id},
            )
            self.assertTrue(bad_approve.isError)
            self.assertIn("draft changed", result_text(bad_approve).lower())

            good_approve = await session.call_tool(
                "run_approve",
                {"batch": "b1", "run": run_id, "session_id": session_id},
            )
            self.assertFalse(good_approve.isError, result_text(good_approve))

            # 8. batch_cancel with run and without run
            cancel_run = await session.call_tool(
                "batch_cancel",
                {"batch": "b1", "run": run_id, "session_id": session_id},
            )
            self.assertFalse(cancel_run.isError, result_text(cancel_run))

            cancel_all = await session.call_tool(
                "batch_cancel",
                {"batch": "b1", "session_id": session_id},
            )
            self.assertFalse(cancel_all.isError, result_text(cancel_all))

            # Validate EVERY intent written in b1 against daemon/src/intent/parse.rs rules
            all_intents = await spool.list_admin("omh/omh/batches/b1/intent/")
            self.assertEqual(len(all_intents), 5)
            parsed_intents = [
                validate_intent_against_bridge_rules(
                    k,
                    await spool.get_admin(k),
                    prefix="omh/omh",
                    expected_batch="b1",
                    expected_session=session_id,
                )
                for k in all_intents
            ]
            approve_intents = [i for i in parsed_intents if i["kind"] == "approve"]
            self.assertEqual(len(approve_intents), 1)
            self.assertEqual(approve_intents[0]["run"], run_id)
            self.assertEqual(approve_intents[0]["digest"], digest)

            cancel_intents = [i for i in parsed_intents if i["kind"] == "cancel"]
            self.assertEqual(len(cancel_intents), 2)
            self.assertEqual({i.get("run") for i in cancel_intents}, {run_id, None})
            whole_batch_cancels = [i for i in cancel_intents if "run" not in i]
            self.assertEqual(len(whole_batch_cancels), 1)

    @async_test(45)
    async def test_scribe_token_auth(self) -> None:
        assert self.spool_bin is not None
        secret = "scribe-secret-token-123456"

        async with (
            start_spool(self.spool_bin) as spool,
            start_scribe(spool.base_url, spool.weftline_token, scribe_token=secret) as scribe,
        ):
            async with httpx.AsyncClient(timeout=10) as client:
                no_auth = await client.post(scribe.url, json={"jsonrpc": "2.0", "id": 1, "method": "initialize"})
                self.assertEqual(no_auth.status_code, 401)
                wrong_auth = await client.post(
                    scribe.url,
                    headers={"Authorization": "Bearer wrong-token"},
                    json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                )
                self.assertEqual(wrong_auth.status_code, 401)

            async with (
                httpx.AsyncClient(headers={"Authorization": f"Bearer {secret}"}, timeout=15) as authed,
                streamable_http_client(scribe.url, http_client=authed) as (read, write, _),
                ClientSession(read, write) as session,
            ):
                await session.initialize()
                res = await session.call_tool("request_list", {"session_id": "sess-auth"})
                self.assertFalse(res.isError)
                self.assertIn("No requests found", result_text(res))


    @async_test(45)
    async def test_projects_pick_the_prefix(self) -> None:
        assert self.spool_bin is not None
        async with (
            start_spool(self.spool_bin) as spool,
            start_scribe(spool.base_url, spool.weftline_token, projects="omh,rosetta") as scribe,
            streamable_http_client(scribe.url) as (read, write, _),
            ClientSession(read, write) as session,
        ):
            await session.initialize()
            args = {"title": "Fix it", "body": "", "session_id": "discord/1:2:3", "id": "fix-1"}
            missing = await session.call_tool("request_add", args)
            self.assertTrue(missing.isError)
            self.assertIn("project is required", result_text(missing))
            unknown = await session.call_tool("request_add", {**args, "project": "nope"})
            self.assertTrue(unknown.isError)
            self.assertIn("unknown project 'nope'", result_text(unknown))

            made = await session.call_tool("request_add", {**args, "project": "rosetta"})
            self.assertFalse(made.isError, result_text(made))
            self.assertEqual(await spool.list_admin("omh/rosetta/requests/"), ["omh/rosetta/requests/fix-1.md"])
            self.assertEqual(await spool.list_admin("omh/omh/requests/"), [])
            in_omh = await session.call_tool(
                "request_list", {"session_id": "discord/1:2:3", "project": "omh"}
            )
            self.assertIn("No requests found", result_text(in_omh))
            opened = await session.call_tool(
                "batch_open",
                {"requests": ["fix-1"], "session_id": "discord/1:2:3", "project": "omh"},
            )
            self.assertTrue(opened.isError)  # fix-1 is rosetta's
            opened = await session.call_tool(
                "batch_open",
                {"requests": ["fix-1"], "session_id": "discord/1:2:3", "project": "rosetta", "batch": "b1"},
            )
            self.assertFalse(opened.isError, result_text(opened))
            intents = await spool.list_admin("omh/rosetta/batches/b1/intent/")
            self.assertEqual(len(intents), 1)

    @async_test(60)
    async def test_concurrent_plan_all_calls_do_not_share_requests(self) -> None:
        assert self.spool_bin is not None
        session_id = "sess-concurrent"
        async with (
            start_spool(self.spool_bin) as spool,
            start_scribe(spool.base_url, spool.weftline_token) as scribe,
            streamable_http_client(scribe.url) as (read, write, _),
            ClientSession(read, write) as session,
        ):
            await session.initialize()
            for req_id in ("req-a", "req-b", "req-c"):
                made = await session.call_tool(
                    "request_add",
                    {"title": req_id, "body": "", "session_id": session_id, "id": req_id},
                )
                self.assertFalse(made.isError, result_text(made))
            results = await asyncio.gather(
                *(
                    session.call_tool("batch_open", {"session_id": session_id, "batch": f"c-{i}"})
                    for i in range(3)
                )
            )
            ok = [r for r in results if not r.isError]
            self.assertEqual(len(ok), 1, [result_text(r) for r in results])
            for r in results:
                if r.isError:
                    self.assertEqual(result_text(r), "No unplanned requests in project 'omh'.")

    @async_test(60)
    async def test_batch_open_plans_all_unplanned_requests(self) -> None:
        assert self.spool_bin is not None
        session_id = "sess-all-unplanned"
        async with (
            start_spool(self.spool_bin) as spool,
            start_scribe(spool.base_url, spool.weftline_token) as scribe,
            streamable_http_client(scribe.url) as (read, write, _),
            ClientSession(read, write) as session,
        ):
            await session.initialize()
            for req_id in ("req-a", "req-b"):
                made = await session.call_tool(
                    "request_add",
                    {"title": req_id, "body": "", "session_id": session_id, "id": req_id},
                )
                self.assertFalse(made.isError, result_text(made))

            # Omitting requests plans every request in the project.
            opened = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "all-1"}
            )
            self.assertFalse(opened.isError, result_text(opened))
            self.assertIn("Opened batch 'all-1' (2 request(s)) via ", result_text(opened))
            self.assertTrue(result_text(opened).endswith(": req-a, req-b"), result_text(opened))
            intents = await spool.list_admin("omh/omh/batches/all-1/intent/")
            self.assertEqual(len(intents), 1)
            fm = validate_intent_against_bridge_rules(
                intents[0],
                await spool.get_admin(intents[0]),
                expected_batch="all-1",
                expected_session=session_id,
            )
            self.assertEqual(fm["kind"], "triage")
            self.assertEqual(fm["requests"], ["req-a", "req-b"])

            # A second call has nothing left to plan.
            again = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "all-2"}
            )
            self.assertTrue(again.isError)
            self.assertEqual(result_text(again), "No unplanned requests in project 'omh'.")
            self.assertEqual(await spool.list_admin("omh/omh/batches/all-2/"), [])

            # A request filed afterwards is planned alone.
            made = await session.call_tool(
                "request_add",
                {"title": "req-c", "body": "", "session_id": session_id, "id": "req-c"},
            )
            self.assertFalse(made.isError, result_text(made))
            opened = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "all-3"}
            )
            self.assertFalse(opened.isError, result_text(opened))
            self.assertTrue(result_text(opened).endswith(": req-c"), result_text(opened))
            intents = await spool.list_admin("omh/omh/batches/all-3/intent/")
            self.assertEqual(len(intents), 1)
            fm = validate_intent_against_bridge_rules(
                intents[0],
                await spool.get_admin(intents[0]),
                expected_batch="all-3",
                expected_session=session_id,
            )
            self.assertEqual(fm["requests"], ["req-c"])

            # An empty list means the same as omitting requests.
            made = await session.call_tool(
                "request_add",
                {"title": "req-d", "body": "", "session_id": session_id, "id": "req-d"},
            )
            self.assertFalse(made.isError, result_text(made))
            opened = await session.call_tool(
                "batch_open", {"session_id": session_id, "requests": [], "batch": "all-4"}
            )
            self.assertFalse(opened.isError, result_text(opened))
            self.assertTrue(result_text(opened).endswith(": req-d"), result_text(opened))

            # More than 10 requests: show 10 IDs and count the rest.
            for index in range(1, 12):
                req_id = f"many-{index:02d}"
                made = await session.call_tool(
                    "request_add",
                    {"title": req_id, "body": "", "session_id": session_id, "id": req_id},
                )
                self.assertFalse(made.isError, result_text(made))
            opened = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "all-5"}
            )
            self.assertFalse(opened.isError, result_text(opened))
            self.assertTrue(
                result_text(opened).endswith(
                    ": many-01, many-02, many-03, many-04, many-05, many-06, many-07, "
                    "many-08, many-09, many-10, …and 1 more"
                ),
                result_text(opened),
            )

    @async_test(60)
    async def test_whole_batch_cancel_frees_requests_again(self) -> None:
        assert self.spool_bin is not None
        session_id = "sess-cancel-free"
        async with (
            start_spool(self.spool_bin) as spool,
            start_scribe(spool.base_url, spool.weftline_token) as scribe,
            streamable_http_client(scribe.url) as (read, write, _),
            ClientSession(read, write) as session,
        ):
            await session.initialize()
            for req_id in ("req-a", "req-b"):
                made = await session.call_tool(
                    "request_add",
                    {"title": req_id, "body": "", "session_id": session_id, "id": req_id},
                )
                self.assertFalse(made.isError, result_text(made))
            opened = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "b1"}
            )
            self.assertFalse(opened.isError, result_text(opened))

            made = await session.call_tool(
                "request_add",
                {"title": "req-c", "body": "", "session_id": session_id, "id": "req-c"},
            )
            self.assertFalse(made.isError, result_text(made))
            opened = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "b2"}
            )
            self.assertFalse(opened.isError, result_text(opened))
            self.assertTrue(result_text(opened).endswith(": req-c"), result_text(opened))

            # Cancelling a single run does not free the batch's requests.
            cancel_run = await session.call_tool(
                "batch_cancel", {"batch": "b2", "run": "r1", "session_id": session_id}
            )
            self.assertFalse(cancel_run.isError, result_text(cancel_run))
            still_planned = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "b2x"}
            )
            self.assertTrue(still_planned.isError)
            self.assertEqual(
                result_text(still_planned), "No unplanned requests in project 'omh'."
            )

            # A cancel intent without run cancels b1 as a whole, freeing its requests.
            await spool.put_admin(
                "omh/omh/batches/b1/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                "---\nkind: cancel\nbatch: b1\n---\n",
            )
            reopened = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "b3"}
            )
            self.assertFalse(reopened.isError, result_text(reopened))
            self.assertTrue(result_text(reopened).endswith(": req-a, req-b"), result_text(reopened))
            intents = await spool.list_admin("omh/omh/batches/b3/intent/")
            self.assertEqual(len(intents), 1)
            fm = validate_intent_against_bridge_rules(
                intents[0],
                await spool.get_admin(intents[0]),
                expected_batch="b3",
                expected_session=session_id,
            )
            self.assertEqual(fm["requests"], ["req-a", "req-b"])

            # req-c is still planned by b2 (its only cancel names a single run).
            none_left = await session.call_tool(
                "batch_open", {"session_id": session_id, "batch": "b4"}
            )
            self.assertTrue(none_left.isError)
            self.assertEqual(result_text(none_left), "No unplanned requests in project 'omh'.")

    @async_test(60)
    async def test_unplanned_requests_are_per_project(self) -> None:
        assert self.spool_bin is not None
        session_id = "discord/1:2:3"
        async with (
            start_spool(self.spool_bin) as spool,
            start_scribe(spool.base_url, spool.weftline_token, projects="omh,rosetta") as scribe,
            streamable_http_client(scribe.url) as (read, write, _),
            ClientSession(read, write) as session,
        ):
            await session.initialize()
            for project, req_id in (("omh", "o-1"), ("omh", "o-2"), ("rosetta", "r-1")):
                made = await session.call_tool(
                    "request_add",
                    {
                        "title": req_id,
                        "body": "",
                        "session_id": session_id,
                        "id": req_id,
                        "project": project,
                    },
                )
                self.assertFalse(made.isError, result_text(made))

            opened = await session.call_tool(
                "batch_open", {"session_id": session_id, "project": "omh", "batch": "o-b1"}
            )
            self.assertFalse(opened.isError, result_text(opened))
            self.assertTrue(result_text(opened).endswith(": o-1, o-2"), result_text(opened))
            intents = await spool.list_admin("omh/omh/batches/o-b1/intent/")
            self.assertEqual(len(intents), 1)
            fm = validate_intent_against_bridge_rules(
                intents[0],
                await spool.get_admin(intents[0]),
                expected_batch="o-b1",
                expected_session=session_id,
            )
            self.assertEqual(fm["requests"], ["o-1", "o-2"])
            self.assertEqual(await spool.list_admin("omh/rosetta/batches/"), [])

            opened = await session.call_tool(
                "batch_open",
                {"session_id": session_id, "project": "rosetta", "batch": "r-b1"},
            )
            self.assertFalse(opened.isError, result_text(opened))
            self.assertTrue(result_text(opened).endswith(": r-1"), result_text(opened))
            intents = await spool.list_admin("omh/rosetta/batches/r-b1/intent/")
            self.assertEqual(len(intents), 1)
            fm = validate_intent_against_bridge_rules(
                intents[0],
                await spool.get_admin(intents[0]),
                prefix="omh/rosetta",
                expected_batch="r-b1",
                expected_session=session_id,
            )
            self.assertEqual(fm["requests"], ["r-1"])

            # A new omh request does not leak into rosetta's unplanned set.
            made = await session.call_tool(
                "request_add",
                {
                    "title": "o-3",
                    "body": "",
                    "session_id": session_id,
                    "id": "o-3",
                    "project": "omh",
                },
            )
            self.assertFalse(made.isError, result_text(made))
            none_left = await session.call_tool(
                "batch_open",
                {"session_id": session_id, "project": "rosetta", "batch": "r-b2"},
            )
            self.assertTrue(none_left.isError)
            self.assertEqual(
                result_text(none_left), "No unplanned requests in project 'rosetta'."
            )
            # ...and rosetta's batch did not plan omh's new request.
            opened = await session.call_tool(
                "batch_open", {"session_id": session_id, "project": "omh", "batch": "o-b2"}
            )
            self.assertFalse(opened.isError, result_text(opened))
            self.assertTrue(result_text(opened).endswith(": o-3"), result_text(opened))

    @async_test(45)
    async def test_spool_root_nested_path(self) -> None:
        assert self.spool_bin is not None
        async with (
            start_spool(self.spool_bin) as spool,
            start_scribe(spool.base_url, spool.admin_token, root="a/b", projects="omh") as scribe,
            streamable_http_client(scribe.url) as (read, write, _),
            ClientSession(read, write) as session,
        ):
            await session.initialize()
            made = await session.call_tool(
                "request_add",
                {"title": "Nested root", "body": "", "session_id": "sess-nested", "id": "nested-1"},
            )
            self.assertFalse(made.isError, result_text(made))
            self.assertEqual(
                await spool.list_admin("a/b/omh/requests/"),
                ["a/b/omh/requests/nested-1.md"],
            )


if __name__ == "__main__":
    unittest.main(verbosity=2)
