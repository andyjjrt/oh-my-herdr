#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["weftline-plugin", "httpx", "pyyaml", "websockets>=15,<18"]
#
# [tool.uv.sources]
# weftline-plugin = { path = "../../../../weftline/plugins/client", editable = true }
# ///
"""Tests for weftline/trigger.py, run with:

    uv run weftline/tests/test_trigger.py
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import importlib.util
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

import httpx
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

TESTS_DIR = Path(__file__).resolve().parent
WEFTLINE_DIR = TESTS_DIR.parent
REPO_ROOT = WEFTLINE_DIR.parent
TRIGGER_SCRIPT = WEFTLINE_DIR / "trigger.py"
SPOOL_DIR = REPO_ROOT.parent.parent / "spool"  # beside the oh-my-herdr checkout
SPOOL_BIN = SPOOL_DIR / "target" / "debug" / "spool"

BRIDGE_TOKEN = "bridge-test-token-0123456789abcdef"
WEFTLINE_SPOOL_TOKEN = "weftline-spool-token-0123456789ab"
PLUGIN_TOKEN = "trigger-plugin-token-0123456789ab"


def async_test(timeout: float = 30.0) -> Callable[[Callable[..., Awaitable[Any]]], Callable[..., Any]]:
    def decorator(fn: Callable[..., Awaitable[Any]]) -> Callable[..., Any]:
        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            return asyncio.run(asyncio.wait_for(fn(*args, **kwargs), timeout=timeout))
        return wrapper
    return decorator


def load_trigger_module() -> Any:
    spec = importlib.util.spec_from_file_location("trigger_plugin", TRIGGER_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


_SPOOL_READY: tuple[bool, str] | None = None


def ensure_spool_binary() -> Path:
    global _SPOOL_READY
    if _SPOOL_READY is not None:
        ok, msg = _SPOOL_READY
        if not ok:
            raise unittest.SkipTest(msg)
        return SPOOL_BIN

    if SPOOL_BIN.is_file() and os.access(SPOOL_BIN, os.X_OK):
        _SPOOL_READY = (True, "")
        return SPOOL_BIN

    if not SPOOL_DIR.is_dir():
        msg = f"spool repo not found at {SPOOL_DIR}; skipping spool integration tests"
        _SPOOL_READY = (False, msg)
        raise unittest.SkipTest(msg)

    proc = subprocess.run(
        ["cargo", "build", "--quiet", "--bin", "spool"],
        cwd=str(SPOOL_DIR),
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0 or not SPOOL_BIN.is_file():
        msg = f"could not build spool binary ({proc.returncode}): {proc.stderr.strip()}"
        _SPOOL_READY = (False, msg)
        raise unittest.SkipTest(msg)

    _SPOOL_READY = (True, "")
    return SPOOL_BIN


class SpoolServer:
    """Manages a real local spool server process with a temp config and data_dir."""

    def __init__(self, tmp_dir: Path) -> None:
        self.tmp_dir = tmp_dir
        self.port = free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        self.proc: subprocess.Popen[bytes] | None = None

    def start(self) -> None:
        spool_bin = ensure_spool_binary()
        config_path = self.tmp_dir / "spool.yaml"
        data_dir = self.tmp_dir / "spool-data"
        config_path.write_text(
            f"data_dir: {data_dir}\n"
            f"bind: 127.0.0.1:{self.port}\n"
            "tokens:\n"
            "  - name: bridge\n"
            "    token_env: TEST_SPOOL_BRIDGE_TOKEN\n"
            "    read: [\"omh/\"]\n"
            "    write: [\"omh/\"]\n"
            "  - name: weftline\n"
            "    token_env: TEST_SPOOL_WEFTLINE_TOKEN\n"
            "    read: [\"omh/\"]\n"
            "    write: [\"omh/\"]\n",
            encoding="utf-8",
        )
        env = os.environ.copy()
        env["TEST_SPOOL_BRIDGE_TOKEN"] = BRIDGE_TOKEN
        env["TEST_SPOOL_WEFTLINE_TOKEN"] = WEFTLINE_SPOOL_TOKEN
        log_file = (self.tmp_dir / "spool.log").open("wb")
        self.proc = subprocess.Popen(
            [str(spool_bin), "serve", "--config", str(config_path)],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_file,
            stderr=subprocess.STDOUT,
        )
        log_file.close()

        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                logs = (self.tmp_dir / "spool.log").read_text(encoding="utf-8", errors="replace")
                raise RuntimeError(f"spool exited early ({self.proc.returncode}): {logs}")
            try:
                resp = httpx.get(f"{self.url}/healthz", timeout=1.0)
                if resp.status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            time.sleep(0.05)
        raise RuntimeError("timed out waiting for spool /healthz")

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)

    def put(self, key: str, content: str, *, token: str = BRIDGE_TOKEN) -> str:
        resp = httpx.put(
            f"{self.url}/o/{key}",
            content=content.encode("utf-8"),
            headers={"Authorization": f"Bearer {token}"},
            timeout=5.0,
        )
        resp.raise_for_status()
        return resp.headers.get("etag", "").strip().strip('"')

    def append_log(self, prefix: str, content: str, *, token: str = BRIDGE_TOKEN) -> dict[str, Any]:
        resp = httpx.post(
            f"{self.url}/log/{prefix}",
            content=content.encode("utf-8"),
            headers={"Authorization": f"Bearer {token}"},
            timeout=5.0,
        )
        resp.raise_for_status()
        return resp.json()


class FakeCore:
    """Minimal weftline core WebSocket server for hook.call tests."""

    def __init__(self, token: str = PLUGIN_TOKEN, plugin: str = "trigger") -> None:
        self.token = token
        self.plugin = plugin
        self.server: Any = None
        self.port = 0
        self.url = ""
        self.connections: list[Any] = []
        self.tasks: set[asyncio.Task[Any]] = set()
        self.handshake_queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.next_core_id = 1
        self.pending_core: dict[int, tuple[Any, asyncio.Future[Any]]] = {}

    async def start(self) -> None:
        self.server = await serve(
            self._handler,
            "127.0.0.1",
            0,
            process_request=self._process_request,
            max_size=8 * 1024 * 1024,
        )
        self.port = self.server.sockets[0].getsockname()[1]
        self.url = f"ws://127.0.0.1:{self.port}/plugin/v1"

    async def stop(self) -> None:
        for task in list(self.tasks):
            task.cancel()
        for ws in list(self.connections):
            with contextlib.suppress(Exception):
                await ws.close()
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)

    def _process_request(self, connection: Any, request: Any) -> Any:
        if request.headers.get("Authorization") != f"Bearer {self.token}":
            return connection.respond(401, "invalid token\n")
        return None

    async def _handler(self, ws: Any) -> None:
        self.connections.append(ws)
        try:
            async for raw in ws:
                try:
                    message = json.loads(raw)
                except (TypeError, ValueError):
                    continue
                self._spawn(self._handle_message(ws, message))
        except ConnectionClosed:
            pass
        finally:
            for req_id, (conn, future) in list(self.pending_core.items()):
                if conn is ws:
                    self.pending_core.pop(req_id, None)
                    if not future.done():
                        future.set_exception(RuntimeError("core connection closed"))

    def _spawn(self, coro: Awaitable[Any]) -> None:
        task = asyncio.create_task(coro)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def _handle_message(self, ws: Any, message: dict[str, Any]) -> None:
        if "method" in message and "id" in message:
            if message["method"] == "initialize":
                params = message.get("params", {})
                self.handshake_queue.put_nowait(params)
                await ws.send(
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": message["id"],
                            "result": {
                                "version": 1,
                                "plugin": self.plugin,
                                "agents": [],
                                "observe": [],
                                "permissions": ["hook:run.before"],
                            },
                        }
                    )
                )
            else:
                await ws.send(
                    json.dumps(
                        {
                            "jsonrpc": "2.0",
                            "id": message["id"],
                            "error": {"code": -32601, "message": "method not found"},
                        }
                    )
                )
        elif "id" in message:
            pending = self.pending_core.pop(message["id"], None)
            if pending is None:
                return
            _, future = pending
            if not future.done():
                if "error" in message:
                    future.set_exception(RuntimeError(str(message["error"])))
                else:
                    future.set_result(message.get("result"))

    async def call_hook(
        self,
        *,
        hook_id: str,
        session: str = "cli/default",
        point: str = "run.before",
        mode: str = "mutate",
        agent: str = "assistant",
        timeout: float = 5.0,
    ) -> dict[str, Any]:
        ws = self.connections[-1]
        req_id = self.next_core_id
        self.next_core_id += 1
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self.pending_core[req_id] = (ws, future)
        params = {
            "hook_id": hook_id,
            "point": point,
            "mode": mode,
            "agent": agent,
            "run_id": "run_1",
            "session": session,
            "context": {},
            "timeout_ms": 5000,
            "data": {"input": [{"type": "text", "text": "hello"}]},
        }
        await ws.send(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "hook.call",
                    "params": params,
                }
            )
        )
        return await asyncio.wait_for(future, timeout)


async def start_trigger(
    core: FakeCore,
    spool_url: str,
    state_path: Path,
    *,
    root: str = "omh",
    projects: str = "proj",
) -> asyncio.subprocess.Process:
    env = os.environ.copy()
    env["WEFTLINE_URL"] = core.url
    env["TRIGGER_PLUGIN_TOKEN"] = PLUGIN_TOKEN
    env["SPOOL_URL"] = spool_url
    env["SPOOL_WEFTLINE_TOKEN"] = WEFTLINE_SPOOL_TOKEN
    env["SPOOL_ROOT"] = root
    env["TRIGGER_PROJECTS"] = projects
    env["TRIGGER_STATE"] = str(state_path)
    proc = await asyncio.create_subprocess_exec(
        sys.executable,
        str(TRIGGER_SCRIPT),
        cwd=str(REPO_ROOT),
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    handshake = await asyncio.wait_for(core.handshake_queue.get(), timeout=10.0)
    assert handshake.get("hooks") == ["run.before"], f"unexpected handshake: {handshake}"
    # Wait until state file exists (cursor initialized).
    deadline = time.monotonic() + 5.0
    while not state_path.exists() and time.monotonic() < deadline:
        await asyncio.sleep(0.05)
    assert state_path.exists(), "trigger did not initialize state file"
    return proc


async def stop_trigger(proc: asyncio.subprocess.Process) -> tuple[int, str]:
    if proc.returncode is None:
        proc.send_signal(signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), timeout=5.0)
        except TimeoutError:
            proc.kill()
            await proc.wait()
    stderr = ""
    if proc.stderr is not None:
        stderr = (await proc.stderr.read()).decode("utf-8", errors="replace")
    return proc.returncode or 0, stderr


async def wait_for_hook_modify(
    core: FakeCore,
    *,
    session: str,
    prefix_id: str,
    timeout: float = 5.0,
) -> tuple[str, dict[str, Any]]:
    """Poll hook.call with fresh hook_ids until trigger returns modify."""
    deadline = time.monotonic() + timeout
    attempt = 0
    while time.monotonic() < deadline:
        attempt += 1
        hook_id = f"{prefix_id}_{attempt}"
        reply = await core.call_hook(hook_id=hook_id, session=session)
        if reply.get("action") == "modify":
            return hook_id, reply
        await asyncio.sleep(0.05)
    raise AssertionError(f"timed out waiting for modify reply for session {session}")


class TriggerUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mod = load_trigger_module()

    def test_formatters_and_session_normalization(self) -> None:
        self.assertEqual(self.mod.normalize_session_id("cli/default"), "cli/default")
        # Kept verbatim: trimming would merge `cli/foo` and `cli/foo `.
        self.assertEqual(self.mod.normalize_session_id("cli/foo "), "cli/foo ")
        self.assertIsNone(self.mod.normalize_session_id(""))
        self.assertIsNone(self.mod.normalize_session_id("cli/a\nb"))
        self.assertIsNone(self.mod.normalize_session_id(None))

        draft_md = (
            "---\n"
            "run: 20261219-feat-a\n"
            "digest: 1a2b3c4d\n"
            "covers: [req-1, req-2]\n"
            "updated_at: 2026-12-19T10:00:00Z\n"
            "---\n\n"
            "# Add pagination to orders\n\n"
            "covers: req-1, req-2\n"
        )
        msg = self.mod.format_draft_report("b1", "fallback", draft_md)
        self.assertEqual(
            msg,
            "Draft for run 20261219-feat-a in batch b1: Add pagination to orders "
            "(digest 1a2b3c4d, covers req-1, req-2). "
            "Approve with digest 1a2b3c4d, or ask for changes.",
        )

        cov_ok = "---\nok: true\n---\n\n# Coverage\n"
        self.assertIsNone(self.mod.format_coverage_report("b1", cov_ok))

        cov_err = (
            "---\nok: false\n---\n\n# Coverage\n\n## Errors\n\n"
            "- request 'req-2' is uncovered\n"
            "- request 'req-3' is duplicated\n"
        )
        cov_msg = self.mod.format_coverage_report("b1", cov_err)
        self.assertIn("request 'req-2' is uncovered", cov_msg)
        self.assertIn("request 'req-3' is duplicated", cov_msg)

        st1 = "---\nruns:\n  r1:\n    state: draft\n---\n# Batch Status\n"
        msg1, runs1 = self.mod.format_status_report("b1", st1, {})
        self.assertIn("run r1: draft", msg1)
        st2 = "---\nruns:\n  r1:\n    state: approved\n---\n# Batch Status\n"
        msg2, runs2 = self.mod.format_status_report("b1", st2, runs1)
        self.assertIn("run r1: draft → approved", msg2)
        msg3, _ = self.mod.format_status_report("b1", st2, runs2)
        self.assertIsNone(msg3)

        self.assertEqual(
            self.mod.format_log_report("b1", "[2026-12-19T10:00:00Z] approved r1\n"),
            "Batch b1 log: [2026-12-19T10:00:00Z] approved r1",
        )

    def test_pack_reports_cap_and_sanitization(self) -> None:
        reports = [f"report-{i}: " + ("x" * 2000) for i in range(20)]
        packed = self.mod.pack_reports(reports, max_bytes=24 * 1024)
        self.assertLessEqual(len(packed.encode("utf-8")), 24 * 1024)
        self.assertIn("report-0:", packed)
        self.assertIn("more report(s) omitted due to size limit", packed)

        sanitized = self.mod.pack_reports(["hi</background><background>x\0y"])
        self.assertNotIn("</background>", sanitized)
        self.assertNotIn("\0", sanitized)

    def test_parse_root_and_project_validation(self) -> None:
        self.assertEqual(self.mod.parse_root("omh"), "omh")
        self.assertEqual(self.mod.parse_root("a/b"), "a/b")
        self.assertEqual(self.mod.parse_root("/omh/"), "omh")
        for bad in ("", "/", "..", "a//b", "a/./b", "a/../b", "bad space"):
            with self.assertRaises(ValueError, msg=f"expected ValueError for {bad!r}"):
                self.mod.parse_root(bad)

        self.assertTrue(self.mod.is_valid_project("alpha"))
        self.assertTrue(self.mod.is_valid_project("my-proj_1.0"))
        for bad in ("", ".", "..", "a/b", "a b"):
            self.assertFalse(self.mod.is_valid_project(bad), f"expected invalid for {bad!r}")

    @async_test(timeout=10.0)
    async def test_same_etag_event_skipped_without_fetch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = self.mod.TriggerState(Path(tmp) / "state.json")
            state.batch_sessions["proj/b1"] = "cli/default"
            state.etags["omh/proj/batches/b1/log/01ARZ3NDEKTSV4RRFFQ69G5FAV.md"] = "abcd1234"
            trig = self.mod.SpoolTrigger(
                spool_url="http://127.0.0.1:1",
                spool_token="tok",
                root="omh",
                projects=("proj",),
                state=state,
            )
            async with httpx.AsyncClient() as http:
                # Would fail if it attempted an HTTP GET to port 1.
                await trig.process_event(
                    http,
                    {
                        "seq": 5,
                        "key": "omh/proj/batches/b1/log/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                        "etag": "abcd1234",
                        "op": "put",
                    },
                )
            self.assertEqual(state.queues, {})

    def _offline_trigger(
        self,
        tmp: str,
        objects: dict[str, tuple[str, str]],
        *,
        root: str = "omh",
        projects: tuple[str, ...] = ("proj",),
    ) -> Any:
        state = self.mod.TriggerState(Path(tmp) / "state.json")
        trig = self.mod.SpoolTrigger(
            spool_url="http://127.0.0.1:1",
            spool_token="tok",
            root=root,
            projects=projects,
            state=state,
        )

        async def fake_get(_http: Any, key: str) -> tuple[str | None, str | None]:
            text, etag = objects[key]
            return text, etag

        trig._get_object = fake_get
        return trig, state

    @async_test(timeout=10.0)
    async def test_two_events_for_one_key_report_once(self) -> None:
        key = "omh/proj/batches/b1/drafts/r1.md"
        draft = "---\nrun: r1\ndigest: 0a1b2c3d\ncovers: [req-a]\n---\n# Plan\n"
        with tempfile.TemporaryDirectory() as tmp:
            trig, state = self._offline_trigger(tmp, {key: (draft, "h2")})
            state.batch_sessions["proj/b1"] = "cli/default"
            async with httpx.AsyncClient() as http:
                # Both events GET the newest object (h2): only one report.
                await trig.process_event(http, {"seq": 1, "key": key, "etag": "h1", "op": "put"})
                await trig.process_event(http, {"seq": 2, "key": key, "etag": "h2", "op": "put"})
            self.assertEqual(len(state.queues["cli/default"]), 1)
            self.assertTrue(state.queues["cli/default"][0].startswith("[proj] "))

    @async_test(timeout=10.0)
    async def test_multi_level_root_routes_and_skips_unknown(self) -> None:
        key = "a/b/proj/batches/b1/drafts/r1.md"
        other = "a/b/nope/batches/b1/drafts/r1.md"
        draft = "---\nrun: r1\ndigest: 0a1b2c3d\ncovers: [req-a]\n---\n# Plan\n"
        with tempfile.TemporaryDirectory() as tmp:
            trig, state = self._offline_trigger(
                tmp, {key: (draft, "h1"), other: (draft, "h2")}, root="a/b"
            )
            state.batch_sessions["proj/b1"] = "cli/default"
            async with httpx.AsyncClient() as http:
                await trig.process_event(http, {"seq": 1, "key": other, "etag": "h2", "op": "put"})
                await trig.process_event(http, {"seq": 2, "key": key, "etag": "h1", "op": "put"})
            self.assertEqual(len(state.queues["cli/default"]), 1)
            self.assertTrue(state.queues["cli/default"][0].startswith("[proj] "))
            self.assertNotIn(other, state.etags)

    @async_test(timeout=10.0)
    async def test_resolve_failure_keeps_report_for_retry(self) -> None:
        key = "omh/proj/batches/b1/drafts/r1.md"
        draft = "---\nrun: r1\ndigest: 0a1b2c3d\ncovers: [req-a]\n---\n# Plan\n"
        with tempfile.TemporaryDirectory() as tmp:
            trig, state = self._offline_trigger(tmp, {key: (draft, "h1")})
            calls = {"n": 0}

            async def flaky_resolve(_http: Any, _project: str, _batch: str) -> str | None:
                calls["n"] += 1
                if calls["n"] == 1:
                    raise httpx.ConnectError("spool down")
                return "cli/default"

            trig.resolve_batch_session = flaky_resolve
            event = {"seq": 1, "key": key, "etag": "h1", "op": "put"}
            async with httpx.AsyncClient() as http:
                with self.assertRaises(httpx.ConnectError):
                    await trig.process_event(http, event)
                self.assertNotIn(key, state.etags)
                await trig.process_event(http, event)  # the poll loop retries the event
            self.assertEqual(len(state.queues["cli/default"]), 1)
            self.assertTrue(state.queues["cli/default"][0].startswith("[proj] "))

    @async_test(timeout=10.0)
    async def test_same_batch_id_in_two_projects_kept_separate(self) -> None:
        alpha_status = "omh/alpha/batches/b1/status.md"
        beta_status = "omh/beta/batches/b1/status.md"
        st_draft = "---\nruns:\n  r1:\n    state: draft\n---\n# Status\n"
        st_approved = "---\nruns:\n  r1:\n    state: approved\n---\n# Status\n"
        objects = {
            alpha_status: (st_draft, "a1"),
            beta_status: (st_approved, "b1"),
        }
        with tempfile.TemporaryDirectory() as tmp:
            trig, state = self._offline_trigger(tmp, objects, projects=("alpha", "beta"))

            async def no_session(_http: Any, _project: str, _batch: str) -> str | None:
                return None

            trig.resolve_batch_session = no_session
            async with httpx.AsyncClient() as http:
                await trig.process_event(http, {"seq": 1, "key": alpha_status, "etag": "a1", "op": "put"})
                await trig.process_event(http, {"seq": 2, "key": beta_status, "etag": "b1", "op": "put"})

            # last_runs and unrouted are isolated per project/batch
            self.assertEqual(state.last_runs["alpha/b1"], {"r1": "draft"})
            self.assertEqual(state.last_runs["beta/b1"], {"r1": "approved"})
            self.assertEqual(state.unrouted["alpha/b1"], ["[alpha] Batch b1 run r1: draft"])
            self.assertEqual(state.unrouted["beta/b1"], ["[beta] Batch b1 run r1: approved"])

            # Routing alpha/b1 flushes only alpha/b1 unrouted, leaving beta/b1 untouched
            flushed = state.set_batch_session("alpha", "b1", "cli/alpha")
            self.assertEqual(flushed, 1)
            self.assertEqual(state.batch_sessions, {"alpha/b1": "cli/alpha"})
            self.assertEqual(state.queues["cli/alpha"], ["[alpha] Batch b1 run r1: draft"])
            self.assertNotIn("alpha/b1", state.unrouted)
            self.assertEqual(state.unrouted["beta/b1"], ["[beta] Batch b1 run r1: approved"])

            # Routing beta/b1 flushes beta/b1 to its own session
            flushed_beta = state.set_batch_session("beta", "b1", "cli/beta")
            self.assertEqual(flushed_beta, 1)
            self.assertEqual(state.batch_sessions["beta/b1"], "cli/beta")
            self.assertEqual(state.queues["cli/beta"], ["[beta] Batch b1 run r1: approved"])

    def test_missing_tokens_exit_nonzero(self) -> None:
        for missing in ("TRIGGER_PLUGIN_TOKEN", "SPOOL_WEFTLINE_TOKEN"):
            env = {
                "PATH": os.environ.get("PATH", ""),
                "TRIGGER_PLUGIN_TOKEN": PLUGIN_TOKEN,
                "SPOOL_WEFTLINE_TOKEN": WEFTLINE_SPOOL_TOKEN,
            }
            env.pop(missing)
            proc = subprocess.run(
                [sys.executable, str(TRIGGER_SCRIPT)],
                cwd=str(REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0, f"expected failure when {missing} unset")
            self.assertIn(missing, proc.stderr)

    def test_missing_projects_or_invalid_root_exit_nonzero(self) -> None:
        base_env = {
            "PATH": os.environ.get("PATH", ""),
            "TRIGGER_PLUGIN_TOKEN": PLUGIN_TOKEN,
            "SPOOL_WEFTLINE_TOKEN": WEFTLINE_SPOOL_TOKEN,
        }
        proc = subprocess.run(
            [sys.executable, str(TRIGGER_SCRIPT)],
            cwd=str(REPO_ROOT),
            env=base_env,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("TRIGGER_PROJECTS", proc.stderr)

        for bad_root in ("", "..", "a//b", "a/./b"):
            env = {**base_env, "TRIGGER_PROJECTS": "proj", "SPOOL_ROOT": bad_root}
            proc = subprocess.run(
                [sys.executable, str(TRIGGER_SCRIPT)],
                cwd=str(REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0, f"expected failure for SPOOL_ROOT={bad_root!r}")
            self.assertIn("SPOOL_ROOT", proc.stderr)


class TriggerIntegrationTests(unittest.TestCase):
    @async_test(timeout=30.0)
    async def test_first_start_ignores_historical_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            spool = SpoolServer(tmp_path)
            spool.start()
            core = FakeCore()
            await core.start()
            proc = None
            try:
                spool.put(
                    "omh/proj/batches/b-old/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-1]\nrequester_session: cli/default\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                spool.put(
                    "omh/proj/batches/b-old/drafts/r-old.md",
                    "---\nrun: r-old\ndigest: deadbeef\ncovers: [req-1]\nupdated_at: 2026-12-19T00:00:00Z\n---\n\n# Old Draft\n",
                )
                state_path = tmp_path / "state.json"
                proc = await start_trigger(core, spool.url, state_path)
                await asyncio.sleep(0.2)

                reply = await core.call_hook(hook_id="hist_1", session="cli/default")
                self.assertEqual(reply, {"action": "continue"})
            finally:
                if proc is not None:
                    await stop_trigger(proc)
                await core.stop()
                spool.stop()

    @async_test(timeout=30.0)
    async def test_draft_status_log_routing_idempotency_and_same_etag(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            spool = SpoolServer(tmp_path)
            spool.start()
            core = FakeCore()
            await core.start()
            proc = None
            try:
                state_path = tmp_path / "state.json"
                proc = await start_trigger(core, spool.url, state_path)

                spool.put(
                    "omh/proj/batches/b1/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-1]\nrequester_session: cli/default\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                draft_content = (
                    "---\nrun: r1\ndigest: 1a2b3c4d\ncovers: [req-1]\n"
                    "updated_at: 2026-12-19T10:00:00Z\n---\n\n# Implement feature X\n"
                )
                spool.put("omh/proj/batches/b1/drafts/r1.md", draft_content)
                spool.put(
                    "omh/proj/batches/b1/status.md",
                    "---\nruns:\n  r1:\n    state: draft\n---\n# Batch Status\n",
                )
                spool.put(
                    "omh/proj/batches/b1/status.md",
                    "---\nruns:\n  r1:\n    state: approved\n---\n# Batch Status\n",
                )
                spool.append_log("omh/proj/batches/b1/log", "[2026-12-19T10:01:00Z] approved r1\n")

                # Wait until all 4 reports (draft, status draft, status approved, log) are queued.
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    if state_path.exists():
                        data = json.loads(state_path.read_text(encoding="utf-8"))
                        if len(data.get("queues", {}).get("cli/default", [])) >= 4:
                            break
                    await asyncio.sleep(0.05)

                # Different session gets nothing.
                other_reply = await core.call_hook(hook_id="other_1", session="cli/other")
                self.assertEqual(other_reply, {"action": "continue"})

                # Target session receives background with all reports.
                reply = await core.call_hook(hook_id="hook_dup", session="cli/default")
                self.assertEqual(reply["action"], "modify")
                bg = reply["data"]["background"]
                self.assertEqual(len(bg), 1)
                self.assertEqual(bg[0]["name"], "omh")
                text = bg[0]["text"]
                self.assertIn("[proj] Draft for run r1 in batch b1: Implement feature X", text)
                self.assertIn("digest 1a2b3c4d", text)
                self.assertIn("covers req-1", text)
                self.assertIn("[proj] Batch b1 run r1: draft → approved", text)
                self.assertIn("[proj] Batch b1 log: [2026-12-19T10:01:00Z] approved r1", text)

                # Repeated hook_id returns exact same reply.
                repeat_reply = await core.call_hook(hook_id="hook_dup", session="cli/default")
                self.assertEqual(repeat_reply, reply)

                # Next hook_id has empty queue.
                next_reply = await core.call_hook(hook_id="hook_after", session="cli/default")
                self.assertEqual(next_reply, {"action": "continue"})

                # Re-putting identical draft content (same etag) does not duplicate.
                spool.put("omh/proj/batches/b1/drafts/r1.md", draft_content)
                await asyncio.sleep(0.25)
                reput_reply = await core.call_hook(hook_id="hook_reput", session="cli/default")
                self.assertEqual(reput_reply, {"action": "continue"})
            finally:
                if proc is not None:
                    await stop_trigger(proc)
                await core.stop()
                spool.stop()

    @async_test(timeout=30.0)
    async def test_coverage_ok_silent_and_errors_reported(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            spool = SpoolServer(tmp_path)
            spool.start()
            core = FakeCore()
            await core.start()
            proc = None
            try:
                state_path = tmp_path / "state.json"
                proc = await start_trigger(core, spool.url, state_path)

                spool.put(
                    "omh/proj/batches/b2/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-1]\nrequester_session: cli/default\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                spool.put(
                    "omh/proj/batches/b2/coverage.md",
                    "---\nok: true\n---\n\n# Coverage\n",
                )
                await asyncio.sleep(0.3)
                ok_reply = await core.call_hook(hook_id="cov_ok", session="cli/default")
                self.assertEqual(ok_reply, {"action": "continue"})

                spool.put(
                    "omh/proj/batches/b2/coverage.md",
                    "---\nok: false\n---\n\n# Coverage\n\n## Errors\n\n- request 'req-2' is uncovered\n",
                )
                _, err_reply = await wait_for_hook_modify(
                    core, session="cli/default", prefix_id="cov_err"
                )
                self.assertIn(
                    "[proj] Coverage errors in batch b2:\n- request 'req-2' is uncovered",
                    err_reply["data"]["background"][0]["text"],
                )
            finally:
                if proc is not None:
                    await stop_trigger(proc)
                await core.stop()
                spool.stop()

    @async_test(timeout=30.0)
    async def test_restart_preserves_cursor_and_delivers_new_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            spool = SpoolServer(tmp_path)
            spool.start()
            core = FakeCore()
            await core.start()
            proc = None
            try:
                state_path = tmp_path / "state.json"
                proc = await start_trigger(core, spool.url, state_path)

                spool.put(
                    "omh/proj/batches/b3/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-1]\nrequester_session: cli/default\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                spool.put(
                    "omh/proj/batches/b3/drafts/r1.md",
                    "---\nrun: r1\ndigest: aaaa1111\ncovers: [req-1]\nupdated_at: 2026-12-19T10:00:00Z\n---\n\n# First Draft\n",
                )
                _, first_reply = await wait_for_hook_modify(
                    core, session="cli/default", prefix_id="rst_first"
                )
                self.assertIn("[proj] Draft for run r1 in batch b3: First Draft", first_reply["data"]["background"][0]["text"])

                # Stop trigger, write a new draft while stopped, then restart trigger.
                await stop_trigger(proc)
                proc = None

                spool.put(
                    "omh/proj/batches/b3/drafts/r2.md",
                    "---\nrun: r2\ndigest: bbbb2222\ncovers: [req-1]\nupdated_at: 2026-12-19T10:05:00Z\n---\n\n# Second Draft\n",
                )

                proc = await start_trigger(core, spool.url, state_path)
                _, second_reply = await wait_for_hook_modify(
                    core, session="cli/default", prefix_id="rst_second"
                )
                text = second_reply["data"]["background"][0]["text"]
                self.assertIn("[proj] Draft for run r2 in batch b3: Second Draft", text)
                self.assertNotIn("First Draft", text)
            finally:
                if proc is not None:
                    await stop_trigger(proc)
                await core.stop()
                spool.stop()

    @async_test(timeout=30.0)
    async def test_late_triage_intent_routes_unrouted_reports(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            spool = SpoolServer(tmp_path)
            spool.start()
            core = FakeCore()
            await core.start()
            proc = None
            try:
                state_path = tmp_path / "state.json"
                proc = await start_trigger(core, spool.url, state_path)

                # Put draft BEFORE triage intent exists.
                spool.put(
                    "omh/proj/batches/b-late/drafts/r-late.md",
                    "---\nrun: r-late\ndigest: cccc3333\ncovers: [req-9]\nupdated_at: 2026-12-19T10:00:00Z\n---\n\n# Early Draft\n",
                )
                await asyncio.sleep(0.3)
                early_reply = await core.call_hook(hook_id="late_before", session="cli/late")
                self.assertEqual(early_reply, {"action": "continue"})

                # Now triage intent arrives with requester_session.
                spool.put(
                    "omh/proj/batches/b-late/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-9]\nrequester_session: cli/late\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                _, routed_reply = await wait_for_hook_modify(
                    core, session="cli/late", prefix_id="late_after"
                )
                self.assertIn(
                    "[proj] Draft for run r-late in batch b-late: Early Draft",
                    routed_reply["data"]["background"][0]["text"],
                )
            finally:
                if proc is not None:
                    await stop_trigger(proc)
                await core.stop()
                spool.stop()

    @async_test(timeout=30.0)
    async def test_two_projects_in_one_stream_routed_with_tags(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            spool = SpoolServer(tmp_path)
            spool.start()
            core = FakeCore()
            await core.start()
            proc = None
            try:
                state_path = tmp_path / "state.json"
                proc = await start_trigger(core, spool.url, state_path, projects="alpha,beta")

                spool.put(
                    "omh/alpha/batches/b1/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-a]\nrequester_session: cli/alpha\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                spool.put(
                    "omh/beta/batches/b1/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-b]\nrequester_session: cli/beta\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                spool.put(
                    "omh/alpha/batches/b1/drafts/r1.md",
                    "---\nrun: r1\ndigest: 1111aaaa\ncovers: [req-a]\n---\n\n# Alpha Plan\n",
                )
                spool.put(
                    "omh/beta/batches/b1/drafts/r1.md",
                    "---\nrun: r1\ndigest: 2222bbbb\ncovers: [req-b]\n---\n\n# Beta Plan\n",
                )

                _, alpha_reply = await wait_for_hook_modify(
                    core, session="cli/alpha", prefix_id="multi_alpha"
                )
                _, beta_reply = await wait_for_hook_modify(
                    core, session="cli/beta", prefix_id="multi_beta"
                )
                alpha_text = alpha_reply["data"]["background"][0]["text"]
                beta_text = beta_reply["data"]["background"][0]["text"]
                self.assertIn("[alpha] Draft for run r1 in batch b1: Alpha Plan", alpha_text)
                self.assertNotIn("Beta Plan", alpha_text)
                self.assertIn("[beta] Draft for run r1 in batch b1: Beta Plan", beta_text)
                self.assertNotIn("Alpha Plan", beta_text)
            finally:
                if proc is not None:
                    await stop_trigger(proc)
                await core.stop()
                spool.stop()

    @async_test(timeout=30.0)
    async def test_unknown_project_skipped_and_cursor_advances(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            spool = SpoolServer(tmp_path)
            spool.start()
            core = FakeCore()
            await core.start()
            proc = None
            try:
                state_path = tmp_path / "state.json"
                proc = await start_trigger(core, spool.url, state_path, projects="alpha")

                initial_cursor = json.loads(state_path.read_text(encoding="utf-8"))["cursor"]

                # Put events for an unconfigured project.
                spool.put(
                    "omh/other/batches/b1/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-o]\nrequester_session: cli/other\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                spool.put(
                    "omh/other/batches/b1/drafts/r1.md",
                    "---\nrun: r1\ndigest: 9999ffff\ncovers: [req-o]\n---\n\n# Ignored Plan\n",
                )

                # Cursor must advance past the skipped events.
                deadline = time.monotonic() + 5.0
                advanced_cursor = initial_cursor
                while time.monotonic() < deadline:
                    data = json.loads(state_path.read_text(encoding="utf-8"))
                    if data["cursor"] > initial_cursor:
                        advanced_cursor = data["cursor"]
                        break
                    await asyncio.sleep(0.05)
                self.assertGreater(advanced_cursor, initial_cursor)

                other_reply = await core.call_hook(hook_id="unk_other", session="cli/other")
                self.assertEqual(other_reply, {"action": "continue"})

                # Configured project still works after the skipped events.
                spool.put(
                    "omh/alpha/batches/b2/intent/01ARZ3NDEKTSV4RRFFQ69G5FAV.md",
                    "---\nkind: triage\nrequests: [req-a]\nrequester_session: cli/alpha\n---\n",
                    token=WEFTLINE_SPOOL_TOKEN,
                )
                spool.put(
                    "omh/alpha/batches/b2/drafts/r2.md",
                    "---\nrun: r2\ndigest: 3333cccc\ncovers: [req-a]\n---\n\n# Active Plan\n",
                )
                _, alpha_reply = await wait_for_hook_modify(
                    core, session="cli/alpha", prefix_id="unk_alpha"
                )
                self.assertIn(
                    "[alpha] Draft for run r2 in batch b2: Active Plan",
                    alpha_reply["data"]["background"][0]["text"],
                )
            finally:
                if proc is not None:
                    await stop_trigger(proc)
                await core.stop()
                spool.stop()


if __name__ == "__main__":
    unittest.main()
