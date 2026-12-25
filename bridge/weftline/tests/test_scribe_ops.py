#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["mcp>=1.30,<2", "httpx", "pyyaml"]
# ///
"""Tests for bridge v2 scribe_ops, bindings, mcp_server, and config against a real spool server.

Run with:
    uv run weftline/tests/test_scribe_ops.py
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import re
import socket
import sys
import tempfile
import unittest
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
from mcp import ClientSession, types
from mcp.client.streamable_http import streamable_http_client

WEFTLINE_DIR = Path(__file__).resolve().parents[1]
if str(WEFTLINE_DIR) not in sys.path:
    sys.path.insert(0, str(WEFTLINE_DIR))

from omh_discord import scribe_ops as ops
from omh_discord.bindings import BindingConflictError, BindingError, Bindings
from omh_discord.config import ConfigError, load_settings
from omh_discord.mcp_server import (
    EXPOSED_TOOLS,
    build_http_app,
    create_uvicorn_server,
    validate_listen_config,
)
from omh_discord.scribe_ops import (
    ConflictError,
    NotFoundError,
    SpoolClient,
    SpoolError,
    ValidationError,
    is_loopback_host,
    is_valid_digest,
    is_valid_id,
    is_valid_ulid,
    new_ulid,
    normalize_ulid,
    parse_root,
    split_frontmatter,
    validate_session_id,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
SPOOL_REPO = REPO_ROOT.parent.parent / "spool"

CROCKFORD_RE = re.compile(r"^[0-7][0-9A-HJKMNP-TV-Z]{25}$")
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


def parse_strict_frontmatter(md: str) -> tuple[dict[str, Any], str]:
    fm, body = split_frontmatter(md)
    assert fm is not None, f"expected valid YAML frontmatter: {md!r}"
    return fm, body


def validate_v2_intent(
    key: str,
    md: str,
    *,
    root: str = "omh",
    project: str = "omh",
    expected_session: str,
) -> dict[str, Any]:
    """Validate an intent file against bridge/PROTOCOL.md v2 rules."""
    intent_prefix = f"{root}/{project}/intent/"
    assert key.startswith(intent_prefix) and key.endswith(".md"), f"bad intent key: {key}"
    stem = key[len(intent_prefix) : -3]
    assert CROCKFORD_RE.fullmatch(stem), f"intent stem not a valid ULID: {stem!r}"

    fm, _ = parse_strict_frontmatter(md)
    assert "batch" not in fm, f"v2 intent must not contain 'batch': {fm!r}"
    assert fm.get("requester_session") == expected_session, (
        f"requester_session mismatch: {fm.get('requester_session')!r} != {expected_session!r}"
    )

    kind = fm.get("kind")
    assert kind in ALLOWED_KINDS, f"unexpected kind: {kind!r}"

    if kind == "triage":
        reqs = fm.get("requests")
        assert isinstance(reqs, list) and len(reqs) > 0, f"invalid triage requests: {reqs!r}"
        for req in reqs:
            assert isinstance(req, str) and is_valid_id(req), f"invalid req id: {req!r}"
    elif kind == "revise":
        run = fm.get("run")
        fb = fm.get("feedback")
        assert isinstance(run, str) and is_valid_id(run), f"invalid run id: {run!r}"
        fb_prefix = f"{root}/{project}/feedback/"
        assert isinstance(fb, str) and fb.startswith(fb_prefix), f"bad feedback key: {fb!r}"
        rest = fb[len(fb_prefix) :]
        assert rest and not rest.startswith("/") and not rest.endswith("/")
        assert all(is_valid_id(seg) for seg in rest.split("/"))
    elif kind == "approve":
        run = fm.get("run")
        digest = fm.get("digest")
        assert isinstance(run, str) and is_valid_id(run), f"invalid run id: {run!r}"
        assert isinstance(digest, str) and is_valid_digest(digest), f"invalid digest: {digest!r}"
    elif kind == "cancel":
        run = fm.get("run")
        assert isinstance(run, str) and is_valid_id(run), f"invalid run id: {run!r}"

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
                for _ in range(50):
                    if proc.returncode is not None:
                        stderr = (await proc.stderr.read()).decode("utf-8", "replace")
                        raise RuntimeError(f"spool exited early ({proc.returncode}): {stderr}")
                    try:
                        r = await client.get(f"{base_url}/healthz")
                        if r.status_code == 200:
                            break
                    except httpx.HTTPError:
                        pass
                    await asyncio.sleep(0.1)
                else:
                    raise RuntimeError("spool did not become healthy in time")
            yield spool
        finally:
            await spool.stop()


@contextlib.asynccontextmanager
async def start_mcp_server(
    spool_client: SpoolClient,
    bindings: Bindings,
    *,
    token: str | None = None,
) -> AsyncIterator[str]:
    port = free_port()
    server = create_uvicorn_server(
        spool_client,
        bindings,
        host="127.0.0.1",
        port=port,
        token=token,
        install_signal_handlers=False,
    )
    task = asyncio.create_task(server.serve())
    try:
        for _ in range(100):
            if server.started:
                break
            if task.done():
                exc = task.exception()
                raise RuntimeError(f"MCP server exited early: {exc}")
            await asyncio.sleep(0.05)
        else:
            raise RuntimeError("MCP server did not start in time")
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        server.should_exit = True
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.wait_for(task, 10)


# ---------------------------------------------------------------------------
# Unit tests: validation, config, bindings, mock-HTTP error handling
# ---------------------------------------------------------------------------


class ValidationUnitTests(unittest.TestCase):
    def test_id_validation(self) -> None:
        self.assertTrue(is_valid_id("req-1"))
        self.assertTrue(is_valid_id("a.b_c-1"))
        self.assertTrue(is_valid_id("x" * 80))
        self.assertFalse(is_valid_id(""))
        self.assertFalse(is_valid_id("."))
        self.assertFalse(is_valid_id(".."))
        self.assertFalse(is_valid_id("a/b"))
        self.assertFalse(is_valid_id("a b"))
        self.assertFalse(is_valid_id("x" * 81))
        self.assertFalse(is_valid_id(123))

    def test_digest_and_ulid_validation(self) -> None:
        self.assertTrue(is_valid_digest("0123abcd"))
        self.assertFalse(is_valid_digest("0123ABCD"))
        self.assertFalse(is_valid_digest("0123abc"))
        self.assertFalse(is_valid_digest(12345678))

        u = new_ulid()
        self.assertEqual(len(u), 26)
        self.assertTrue(is_valid_ulid(u))
        self.assertTrue(is_valid_ulid(u.lower()))
        self.assertEqual(normalize_ulid(u.lower()), u)
        self.assertFalse(is_valid_ulid("README"))
        self.assertFalse(is_valid_ulid("8" + "0" * 25))  # first char must be 0-7

    def test_session_id_validation_s11(self) -> None:
        self.assertEqual(validate_session_id("discord/1:2:3"), "discord/1:2:3")
        # S11: HTML comment sequence is no longer special-cased.
        self.assertEqual(validate_session_id("sess-->ok"), "sess-->ok")

        bad_sessions = [
            "",
            "\t",
            "abc\tdef",
            "abc\x01def",
            "abc\x00def",
            "abc\ndef",
            "abc\rdef",
            "abc\x1fdef",
            "abc\x7fdef",
            "\x7f",
            "x" * 257,
        ]
        for bad in bad_sessions:
            with self.subTest(bad=repr(bad)), self.assertRaises(ValidationError):
                validate_session_id(bad)

    def test_parse_root_and_loopback(self) -> None:
        self.assertEqual(parse_root("omh"), "omh")
        self.assertEqual(parse_root("/omh/v2/"), "omh/v2")
        for bad in ("", "   ", "/", "omh/../x", "omh//v2", "omh/./v2"):
            with self.assertRaises(ValueError):
                parse_root(bad)

        for host in ("127.0.0.1", "127.0.0.42", "localhost", "LOCALHOST", "::1", "[::1]"):
            self.assertTrue(is_loopback_host(host), host)
        for host in ("0.0.0.0", "::", "192.168.1.5", "example.com", ""):
            self.assertFalse(is_loopback_host(host), host)


class ConfigUnitTests(unittest.TestCase):
    def _base_env(self) -> dict[str, str]:
        return {
            "DISCORD_BOT_TOKEN": "bot-secret",
            "DISCORD_ALLOWED_USERS": "111, 222",
            "DISCORD_PLUGIN_TOKEN": "plugin-secret",
            "SPOOL_WEFTLINE_TOKEN": "spool-secret",
        }

    def test_load_settings_defaults_without_discord_projects(self) -> None:
        s = load_settings(self._base_env())
        self.assertEqual(s.allowed_users, frozenset({111, 222}))
        self.assertEqual(s.spool_root, "omh")
        self.assertEqual(s.scribe_host, "127.0.0.1")
        self.assertEqual(s.scribe_port, 8790)
        self.assertIsNone(s.scribe_token)
        self.assertFalse(hasattr(s, "channel_projects"))
        # Tokens must never appear in repr
        rep = repr(s)
        for secret in ("bot-secret", "plugin-secret", "spool-secret"):
            self.assertNotIn(secret, rep)

    def test_non_loopback_requires_scribe_token(self) -> None:
        env = self._base_env()
        env["SCRIBE_HOST"] = "0.0.0.0"
        with self.assertRaises(ConfigError):
            load_settings(env)

        env["SCRIBE_TOKEN"] = "tok-123"
        s = load_settings(env)
        self.assertEqual(s.scribe_host, "0.0.0.0")
        self.assertEqual(s.scribe_token, "tok-123")
        self.assertNotIn("tok-123", repr(s))

        # Loopback variants allowed without token
        for host in ("localhost", "LOCALHOST", "::1", "[::1]", "127.0.0.1"):
            env2 = self._base_env()
            env2["SCRIBE_HOST"] = host
            s2 = load_settings(env2)
            self.assertEqual(s2.scribe_host, host)

    def test_invalid_port_rejected(self) -> None:
        for bad in ("0", "70000", "abc"):
            env = self._base_env()
            env["SCRIBE_PORT"] = bad
            with self.assertRaises(ConfigError):
                load_settings(env)


class BindingsUnitTests(unittest.TestCase):
    def test_bind_conflicts_force_clear_and_persistence(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bindings.json"
            b = Bindings(path)

            rec = b.bind(1001, "omh", 42)
            self.assertEqual(rec.state, "pending")
            self.assertEqual(rec.bound_by, 42)
            self.assertIsNone(b.project_of(1001))
            self.assertEqual(b.project_of(1001, include_pending=True), "omh")
            self.assertEqual(b.channel_of("omh"), 1001)
            self.assertEqual(b.active_projects(), frozenset())
            self.assertEqual(b.all_projects(), frozenset({"omh"}))

            # Mark ok enables the project
            marked = b.mark("omh", "ok")
            assert marked is not None
            self.assertEqual(marked.state, "ok")
            self.assertEqual(b.project_of(1001), "omh")
            self.assertEqual(b.active_projects(), frozenset({"omh"}))

            # Thread -> parent lookup
            self.assertEqual(b.project_of(9999, parent_id=1001), "omh")
            self.assertIsNone(b.project_of(9999, parent_id=2002))

            # 1:1 conflict: another channel trying to bind "omh" fails and names channel 1001
            with self.assertRaises(BindingConflictError) as ctx:
                b.bind(2002, "omh", 43)
            self.assertEqual(ctx.exception.current_channel_id, 1001)
            self.assertIn("1001", str(ctx.exception))

            # force=True transfers binding to 2002
            moved = b.bind(2002, "omh", 43, force=True)
            self.assertEqual(moved.channel_id, 2002)
            self.assertEqual(moved.state, "pending")
            self.assertIsNone(b.get_by_channel(1001))
            self.assertEqual(b.channel_of("omh"), 2002)

            # Persistence across reload
            b.mark("omh", "ok")
            b2 = Bindings(path)
            self.assertEqual(b2.project_of(2002), "omh")
            self.assertEqual(b2.channel_of("omh"), 2002)
            self.assertEqual(b2.active_projects(), frozenset({"omh"}))

            # Re-binding same channel to a new project removes old project
            b2.bind(2002, "rosetta", 44)
            self.assertIsNone(b2.channel_of("omh"))
            self.assertEqual(b2.channel_of("rosetta"), 2002)

            # mark("error") clears the pending binding
            removed = b2.mark("rosetta", "error")
            assert removed is not None
            self.assertEqual(removed.project, "rosetta")
            self.assertIsNone(b2.channel_of("rosetta"))
            self.assertEqual(b2.all_projects(), frozenset())

            # clear() removes binding and returns None if absent
            b2.bind(3003, "alpha", 45, state="ok")
            cleared = b2.clear(3003)
            assert cleared is not None
            self.assertEqual(cleared.project, "alpha")
            self.assertIsNone(b2.clear(3003))

            # Reload confirms empty
            b3 = Bindings(path)
            self.assertEqual(b3.all_bindings(), ())

    def test_corrupt_file_recovery(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bindings.json"
            path.write_text("{not valid json", encoding="utf-8")

            b = Bindings(path)
            self.assertEqual(b.all_bindings(), ())
            self.assertFalse(path.exists())
            corrupt_files = list(Path(tmp).glob("bindings.json.corrupt.*"))
            self.assertEqual(len(corrupt_files), 1)
            self.assertEqual(corrupt_files[0].read_text(encoding="utf-8"), "{not valid json")

            # Duplicate project in JSON is also treated as corrupt
            path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "bindings": [
                            {
                                "channel_id": "1",
                                "project": "dup",
                                "state": "ok",
                                "bound_by": "10",
                                "updated_at": "2026-12-20T00:00:00Z",
                            },
                            {
                                "channel_id": "2",
                                "project": "dup",
                                "state": "ok",
                                "bound_by": "10",
                                "updated_at": "2026-12-20T00:00:00Z",
                            },
                        ],
                    }
                ),
                encoding="utf-8",
            )
            b2 = Bindings(path)
            self.assertEqual(b2.all_bindings(), ())
            self.assertEqual(len(list(Path(tmp).glob("bindings.json.corrupt.*"))), 2)

    def test_invalid_inputs_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            b = Bindings.in_dir(Path(tmp))
            with self.assertRaises(BindingError):
                b.bind(1, "../bad", 10)
            with self.assertRaises(BindingError):
                b.bind(True, "omh", 10)  # type: ignore[arg-type]
            with self.assertRaises(BindingError):
                b.mark("omh", "bogus")  # type: ignore[arg-type]


class ProjectStatusErrorTests(unittest.TestCase):
    @async_test(15)
    async def test_project_status_raises_on_non_200_drafts_list_s15(self) -> None:
        """S15: non-200 on drafts/ listing must raise SpoolError instead of returning empty."""

        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/o":
                prefix = request.url.params.get("prefix", "")
                if prefix.endswith("/requests/"):
                    return httpx.Response(200, json=[])
                if prefix.endswith("/drafts/"):
                    return httpx.Response(503, text="spool backend unavailable")
            if request.url.path.endswith("/status.md"):
                return httpx.Response(404, text="not found")
            return httpx.Response(500, text="unexpected")

        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport) as client:
            spool = SpoolClient("http://spool.test", "tok", "omh", http_client=client)
            with self.assertRaises(SpoolError) as ctx:
                await ops.project_status(spool, "omh", "discord/1:2:3")
            self.assertIn("503", str(ctx.exception))

    @async_test(15)
    async def test_project_status_raises_on_non_200_status_get_s15(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/o":
                return httpx.Response(200, json=[])
            if request.url.path.endswith("/status.md"):
                return httpx.Response(500, text="internal error")
            return httpx.Response(404)

        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport) as client:
            spool = SpoolClient("http://spool.test", "tok", "omh", http_client=client)
            with self.assertRaises(SpoolError) as ctx:
                await ops.project_status(spool, "omh", "discord/1:2:3")
            self.assertIn("500", str(ctx.exception))

    @async_test(15)
    async def test_corrupt_status_and_unquoted_numeric_digest_y1(self) -> None:
        def handler_corrupt(request: httpx.Request) -> httpx.Response:
            if request.url.path == "/o":
                return httpx.Response(200, json=[])
            if request.url.path.endswith("/status.md"):
                return httpx.Response(200, text="not frontmatter at all")
            return httpx.Response(404)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler_corrupt)) as client:
            spool = SpoolClient("http://spool.test", "tok", "omh", http_client=client)
            with self.assertRaises(SpoolError):
                await ops.project_status(spool, "omh", "discord/1:2:3")

        def handler_y1(request: httpx.Request) -> httpx.Response:
            if request.url.path.endswith("/drafts/r1.md"):
                # Unquoted numeric digest is parsed as int by YAML 1.1; must be rejected.
                return httpx.Response(
                    200,
                    text="---\nrun: r1\ndigest: 12345678\ncovers: []\n---\n# R1\n",
                )
            return httpx.Response(404)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler_y1)) as client:
            spool = SpoolClient("http://spool.test", "tok", "omh", http_client=client)
            with self.assertRaises(SpoolError):
                await ops.run_approve(spool, "omh", "r1", "12345678", "discord/1:2:3")

    @async_test(15)
    async def test_project_register_retries_on_cas_412(self) -> None:
        put_attempts = 0

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal put_attempts
            if request.method == "PUT":
                put_attempts += 1
                if request.headers.get("If-None-Match") == "*":
                    return httpx.Response(412, text="exists")
                if put_attempts == 2:
                    return httpx.Response(412, text="etag changed")
                return httpx.Response(200, text="ok")
            if request.method == "GET":
                return httpx.Response(
                    200,
                    headers={"ETag": f'"etag-{put_attempts}"'},
                    text='---\nname: "p1"\nstate: "error"\nerror: "bad"\n---\n',
                )
            return httpx.Response(404)

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            spool = SpoolClient("http://spool.test", "tok", "omh", http_client=client)
            res = await ops.project_register(spool, "p1", "discord/1:2:3")
            self.assertEqual(res.state, "pending")
            self.assertFalse(res.created)
            self.assertEqual(put_attempts, 3)

    def test_mcp_validate_listen_config_refuses_non_loopback_without_token(self) -> None:
        with self.assertRaises(ValueError):
            validate_listen_config("0.0.0.0", 8790, None)
        with self.assertRaises(ValueError):
            validate_listen_config("192.168.1.1", 8790, "")
        validate_listen_config("0.0.0.0", 8790, "secret")
        validate_listen_config("127.0.0.1", 8790, None)
        validate_listen_config("[::1]", 8790, None)
        validate_listen_config("LOCALHOST", 8790, None)

        with tempfile.TemporaryDirectory() as tmp:
            spool = SpoolClient("http://127.0.0.1:8787", "tok", "omh")
            bindings = Bindings.in_dir(Path(tmp))
            with self.assertRaises(ValueError):
                build_http_app(spool, bindings, host="0.0.0.0", port=8790, token=None)


# ---------------------------------------------------------------------------
# Integration tests against a real local spool binary
# ---------------------------------------------------------------------------


class ScribeOpsIntegrationTests(unittest.TestCase):
    spool_bin: Path | None = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.spool_bin = find_spool_binary()
        if cls.spool_bin is None:
            raise unittest.SkipTest(
                f"spool binary not found under {SPOOL_REPO / 'target'} "
                "(build spool with `cargo build` first)"
            )

    @async_test(60)
    async def test_request_add_and_list_and_s14(self) -> None:
        assert self.spool_bin is not None
        session_id = "discord/1:2:3"
        async with start_spool(self.spool_bin) as spool:
            client = SpoolClient(spool.base_url, spool.weftline_token, "omh")

            # Explicit ID
            r1 = await ops.request_add(
                client, "omh", "Add pagination", "Use cursor pagination.", session_id, request_id="req-1"
            )
            self.assertEqual(r1.request_id, "req-1")
            self.assertEqual(r1.key, "omh/omh/requests/req-1.md")
            body = await spool.get_admin(r1.key)
            self.assertIn("# Add pagination", body)
            self.assertIn("Use cursor pagination.", body)

            # Duplicate explicit ID -> ConflictError
            with self.assertRaises(ConflictError):
                await ops.request_add(
                    client, "omh", "Dup", "", session_id, request_id="req-1"
                )

            # Auto-generated ID
            r2 = await ops.request_add(client, "omh", "Fix login flow", "", session_id)
            self.assertTrue(r2.request_id.startswith("fix-login-flow-"))
            self.assertTrue(is_valid_id(r2.request_id))

            # Empty title -> ValidationError
            with self.assertRaises(ValidationError):
                await ops.request_add(client, "omh", "   ", "body", session_id)

            # S14: nested key under requests/ is ignored by request_list
            await spool.put_admin("omh/omh/requests/nested/bad.md", "# Nested\n")

            listed = await ops.request_list(client, "omh", session_id)
            ids = [item.request_id for item in listed.items]
            self.assertEqual(sorted(ids), sorted(["req-1", r2.request_id]))
            self.assertTrue(all(item.state == "unplanned" for item in listed.items))

    @async_test(60)
    async def test_plan_submit_none_vs_empty_vs_explicit_and_unplanned_states(self) -> None:
        assert self.spool_bin is not None
        session_id = "discord/1:2:3"
        async with start_spool(self.spool_bin) as spool:
            client = SpoolClient(spool.base_url, spool.weftline_token, "omh")

            # Create requests covering every state
            all_reqs = [
                "r-absent",
                "r-unplanned",
                "r-submitted",
                "r-in-draft",
                "r-approved",
                "r-done",
                "r-deferred",
                "r-rejected",
            ]
            for req_id in all_reqs:
                await ops.request_add(client, "omh", req_id, "", session_id, request_id=req_id)

            status_md = """---
requests:
  r-unplanned:
    state: unplanned
    submission: null
    run: null
    reason: null
    updated_at: "2026-12-20T15:00:00Z"
  r-submitted:
    state: submitted
    submission: "01ARZ3NDEKTSV4RRFFQ69G5FAV"
    run: null
    reason: null
    updated_at: "2026-12-20T15:00:00Z"
  r-in-draft:
    state: in_draft
    submission: "01ARZ3NDEKTSV4RRFFQ69G5FAV"
    run: "20261220-run1"
    reason: null
    updated_at: "2026-12-20T15:00:00Z"
  r-approved:
    state: approved
    submission: "01ARZ3NDEKTSV4RRFFQ69G5FAV"
    run: "20261220-run2"
    reason: null
    updated_at: "2026-12-20T15:00:00Z"
  r-done:
    state: done
    submission: "01ARZ3NDEKTSV4RRFFQ69G5FAV"
    run: "20261220-run3"
    reason: null
    updated_at: "2026-12-20T15:00:00Z"
  r-deferred:
    state: deferred
    submission: null
    run: null
    reason: "later"
    updated_at: "2026-12-20T15:00:00Z"
  r-rejected:
    state: rejected
    submission: null
    run: null
    reason: "no"
    updated_at: "2026-12-20T15:00:00Z"
---
# Project Status
"""
            await spool.put_admin("omh/omh/status.md", status_md)

            # S7: requests=[] raises ValidationError
            with self.assertRaises(ValidationError):
                await ops.plan_submit(client, "omh", session_id, requests=[])

            # requests=None plans only absent + unplanned
            sub = await ops.plan_submit(client, "omh", session_id, requests=None)
            self.assertEqual(sub.requests, ("r-absent", "r-unplanned"))
            fm = validate_v2_intent(
                sub.intent_key,
                await spool.get_admin(sub.intent_key),
                expected_session=session_id,
            )
            self.assertEqual(fm["kind"], "triage")
            self.assertEqual(fm["requests"], ["r-absent", "r-unplanned"])

            # Explicit requests with duplicates are de-duplicated preserving order (S8)
            sub2 = await ops.plan_submit(
                client,
                "omh",
                session_id,
                requests=["r-unplanned", "r-absent", "r-unplanned"],
            )
            self.assertEqual(sub2.requests, ("r-unplanned", "r-absent"))
            fm2 = validate_v2_intent(
                sub2.intent_key,
                await spool.get_admin(sub2.intent_key),
                expected_session=session_id,
            )
            self.assertEqual(fm2["requests"], ["r-unplanned", "r-absent"])

            # Unknown explicit request -> NotFoundError
            with self.assertRaises(NotFoundError):
                await ops.plan_submit(client, "omh", session_id, requests=["does-not-exist"])

    @async_test(60)
    async def test_project_status_reads_requests_submissions_drafts_only(self) -> None:
        assert self.spool_bin is not None
        session_id = "discord/1:2:3"
        async with start_spool(self.spool_bin) as spool:
            client = SpoolClient(spool.base_url, spool.weftline_token, "omh")
            await ops.request_add(client, "omh", "Req A", "", session_id, request_id="req-a")
            await ops.request_add(client, "omh", "Req B", "", session_id, request_id="req-b")

            await spool.put_admin(
                "omh/omh/status.md",
                """---
submissions:
  "01ARZ3NDEKTSV4RRFFQ69G5FAV":
    state: done
    lead: null
    requests: ["req-a"]
    uncovered: []
    reason: null
    started_at: "2026-12-20T15:00:00Z"
    updated_at: "2026-12-20T15:01:00Z"
requests:
  req-a:
    state: in_draft
    submission: "01ARZ3NDEKTSV4RRFFQ69G5FAV"
    run: "20261220-fix-a"
    reason: null
    updated_at: "2026-12-20T15:01:00Z"
runs:
  "20261220-fix-a":
    state: running
---
# Project Status
""",
            )
            await spool.put_admin(
                "omh/omh/drafts/20261220-fix-a.md",
                """---
run: "20261220-fix-a"
digest: "00000001"
covers: ["req-a"]
submission: "01ARZ3NDEKTSV4RRFFQ69G5FAV"
updated_at: "2026-12-20T15:01:00Z"
---
# Fix A

Plan body.
""",
            )

            st = await ops.project_status(client, "omh", session_id)
            self.assertTrue(st.status_present)
            self.assertEqual(st.unplanned, ("req-b",))
            self.assertEqual(len(st.requests), 2)
            self.assertEqual(len(st.submissions), 1)
            self.assertEqual(st.submissions[0].state, "done")
            self.assertEqual(len(st.drafts), 1)
            self.assertEqual(st.drafts[0].digest, "00000001")
            self.assertEqual(st.drafts[0].covers, ("req-a",))
            self.assertFalse(hasattr(st, "runs"))

    @async_test(60)
    async def test_run_revise_approve_cancel(self) -> None:
        assert self.spool_bin is not None
        session_id = "discord/1:2:3"
        async with start_spool(self.spool_bin) as spool:
            client = SpoolClient(spool.base_url, spool.weftline_token, "omh")

            # run_approve: missing draft -> NotFoundError
            with self.assertRaises(NotFoundError):
                await ops.run_approve(client, "omh", "20261220-r1", "a1b2c3d4", session_id)

            # Put mirrored draft
            await spool.put_admin(
                "omh/omh/drafts/20261220-r1.md",
                """---
run: "20261220-r1"
digest: "a1b2c3d4"
covers: ["req-1"]
submission: null
updated_at: "2026-12-20T15:01:00Z"
---
# R1
""",
            )

            # run_approve: digest mismatch -> ConflictError
            with self.assertRaises(ConflictError):
                await ops.run_approve(client, "omh", "20261220-r1", "deadbeef", session_id)

            # run_approve: matching digest succeeds with S16 "filed" wording
            approved = await ops.run_approve(
                client, "omh", "20261220-r1", "a1b2c3d4", session_id
            )
            self.assertIn("filed", approved.message.lower())
            fm_app = validate_v2_intent(
                approved.intent_key,
                await spool.get_admin(approved.intent_key),
                expected_session=session_id,
            )
            self.assertEqual(fm_app["kind"], "approve")
            self.assertEqual(fm_app["digest"], "a1b2c3d4")

            # run_revise: writes feedback + revise intent
            rev = await ops.run_revise(
                client, "omh", "20261220-r1", "Please split into two waves.", session_id
            )
            fb_text = await spool.get_admin(rev.feedback_key)
            self.assertIn("Please split into two waves.", fb_text)
            fm_rev = validate_v2_intent(
                rev.intent_key,
                await spool.get_admin(rev.intent_key),
                expected_session=session_id,
            )
            self.assertEqual(fm_rev["kind"], "revise")
            self.assertEqual(fm_rev["feedback"], rev.feedback_key)

            # run_cancel: allowed for draft state
            await spool.put_admin(
                "omh/omh/status.md",
                """---
runs:
  "20261220-r1":
    state: draft
  "20261220-r2":
    state: approved
  "20261220-r3":
    state: running
  "20261220-r4":
    state: finished
---
# Status
""",
            )
            cancelled = await ops.run_cancel(client, "omh", "20261220-r1", session_id)
            fm_can = validate_v2_intent(
                cancelled.intent_key,
                await spool.get_admin(cancelled.intent_key),
                expected_session=session_id,
            )
            self.assertEqual(fm_can["kind"], "cancel")
            self.assertEqual(fm_can["run"], "20261220-r1")

            # run_cancel: refused for non-draft states
            for non_draft in ("20261220-r2", "20261220-r3", "20261220-r4"):
                with self.assertRaises(ConflictError):
                    await ops.run_cancel(client, "omh", non_draft, session_id)

    @async_test(60)
    async def test_project_register_create_and_cas_repending(self) -> None:
        assert self.spool_bin is not None
        session_id = "discord/1:2:3"
        async with start_spool(self.spool_bin) as spool:
            client = SpoolClient(spool.base_url, spool.weftline_token, "omh")

            # Initial create -> pending
            reg1 = await ops.project_register(client, "myproj", session_id)
            self.assertTrue(reg1.created)
            self.assertEqual(reg1.state, "pending")
            self.assertEqual(reg1.key, "omh/myproj/project.md")
            fm1, _ = parse_strict_frontmatter(await spool.get_admin(reg1.key))
            self.assertEqual(fm1["name"], "myproj")
            self.assertEqual(fm1["state"], "pending")
            self.assertEqual(fm1["requested_by"], session_id)

            # Bridge marks project.md as error -> project_register CAS-updates back to pending
            await spool.put_admin(
                "omh/myproj/project.md",
                """---
name: "myproj"
requested_by: "discord/1:2:3"
state: "error"
error: "not a git repo"
repo: null
updated_at: "2026-12-20T15:01:00Z"
---
""",
            )
            reg2 = await ops.project_register(client, "myproj", "discord/1:2:9")
            self.assertFalse(reg2.created)
            self.assertEqual(reg2.state, "pending")
            fm2, _ = parse_strict_frontmatter(await spool.get_admin(reg2.key))
            self.assertEqual(fm2["state"], "pending")
            self.assertIsNone(fm2["error"])
            self.assertEqual(fm2["requested_by"], "discord/1:2:9")

            # Bridge marks project.md as ok -> project_register returns ok without rewriting
            await spool.put_admin(
                "omh/myproj/project.md",
                """---
name: "myproj"
requested_by: "discord/1:2:9"
state: "ok"
error: null
repo: "/repos/myproj"
updated_at: "2026-12-20T15:02:00Z"
---
""",
            )
            reg3 = await ops.project_register(client, "myproj", session_id)
            self.assertFalse(reg3.created)
            self.assertEqual(reg3.state, "ok")
            self.assertEqual(reg3.repo, "/repos/myproj")

            # force_recheck=True CAS-updates ok -> pending
            reg4 = await ops.project_register(
                client, "myproj", session_id, force_recheck=True
            )
            self.assertFalse(reg4.created)
            self.assertEqual(reg4.state, "pending")
            fm4, _ = parse_strict_frontmatter(await spool.get_admin(reg4.key))
            self.assertEqual(fm4["state"], "pending")

    @async_test(60)
    async def test_mcp_server_five_tools_bindings_and_auth(self) -> None:
        assert self.spool_bin is not None
        token = "mcp-secret-token-xyz"
        with tempfile.TemporaryDirectory() as tmp:
            bindings = Bindings.in_dir(Path(tmp))
            bindings.bind(100, "omh", 1, state="ok")
            bindings.bind(200, "pending-proj", 1, state="pending")

            async with start_spool(self.spool_bin) as spool:
                client = SpoolClient(spool.base_url, spool.weftline_token, "omh")
                async with start_mcp_server(client, bindings, token=token) as url:
                    # 401 without token or with wrong token
                    async with httpx.AsyncClient(timeout=10) as raw:
                        r_no = await raw.post(url, json={"jsonrpc": "2.0", "id": 1, "method": "initialize"})
                        self.assertEqual(r_no.status_code, 401)
                        r_bad = await raw.post(
                            url,
                            headers={"Authorization": "Bearer wrong"},
                            json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
                        )
                        self.assertEqual(r_bad.status_code, 401)

                    # Valid Bearer token connects and lists exactly the 5 allowed tools
                    headers = {"Authorization": f"Bearer {token}"}
                    async with (
                        httpx.AsyncClient(headers=headers, timeout=15) as http_client,
                        streamable_http_client(url, http_client=http_client) as (read, write, _),
                        ClientSession(read, write) as session,
                    ):
                        await session.initialize()
                        tools = await session.list_tools()
                        tool_names = {t.name for t in tools.tools}
                        self.assertEqual(tool_names, EXPOSED_TOOLS)
                        self.assertNotIn("run_approve", tool_names)
                        self.assertNotIn("run_cancel", tool_names)
                        self.assertNotIn("project_register", tool_names)

                        # Refuses unbound project
                        unbound = await session.call_tool(
                            "request_list",
                            {"session_id": "discord/1:2:3", "project": "nope"},
                        )
                        self.assertTrue(unbound.isError)
                        self.assertIn("not bound", result_text(unbound))

                        # Refuses pending (not ok) project
                        pending_res = await session.call_tool(
                            "request_list",
                            {"session_id": "discord/1:2:3", "project": "pending-proj"},
                        )
                        self.assertTrue(pending_res.isError)
                        self.assertIn("not bound", result_text(pending_res))

                        # Bound+ok project succeeds across tools
                        added = await session.call_tool(
                            "request_add",
                            {
                                "title": "Add search",
                                "body": "Full-text search.",
                                "session_id": "discord/1:2:3",
                                "project": "omh",
                                "id": "req-search",
                            },
                        )
                        self.assertFalse(added.isError, result_text(added))
                        self.assertIn("req-search", result_text(added))

                        listed = await session.call_tool(
                            "request_list",
                            {"session_id": "discord/1:2:3", "project": "omh"},
                        )
                        self.assertFalse(listed.isError, result_text(listed))
                        self.assertIn("req-search", result_text(listed))

                        submitted = await session.call_tool(
                            "plan_submit",
                            {"session_id": "discord/1:2:3", "project": "omh"},
                        )
                        self.assertFalse(submitted.isError, result_text(submitted))
                        self.assertIn("req-search", result_text(submitted))

                        status_res = await session.call_tool(
                            "project_status",
                            {"session_id": "discord/1:2:3", "project": "omh"},
                        )
                        self.assertFalse(status_res.isError, result_text(status_res))
                        self.assertIn("Project: omh", result_text(status_res))

                        rev_res = await session.call_tool(
                            "run_revise",
                            {
                                "run": "20261220-r1",
                                "feedback": "Tighten scope",
                                "session_id": "discord/1:2:3",
                                "project": "omh",
                            },
                        )
                        self.assertFalse(rev_res.isError, result_text(rev_res))
                        self.assertIn("20261220-r1", result_text(rev_res))

                        # S7 via MCP: requests=[] returns isError=True
                        empty_plan = await session.call_tool(
                            "plan_submit",
                            {
                                "session_id": "discord/1:2:3",
                                "project": "omh",
                                "requests": [],
                            },
                        )
                        self.assertTrue(empty_plan.isError)


if __name__ == "__main__":
    unittest.main(verbosity=2)
