"""Entrypoint of the omh-weftline image: weftline core and the merged Discord + scribe plugin.

The two processes in the container are the plugin (omh_discord: Discord bot, weftline client,
spool watcher, side runs and the loopback scribe MCP server on SCRIBE_PORT, default 8790) and
weftline core (port 8787). The entrypoint checks the required settings, starts the plugin first
and waits for its MCP port, then starts weftline core and waits for /healthz; the plugin connects
and reconnects to weftline on its own, so the order cannot deadlock. If either process exits, the
other is stopped and the container exits, so use a restart policy. SIGTERM / SIGINT stop them in
reverse order.

With arguments, runs weftline with those arguments instead (for example `--check`).

SCRIBE_TOKEN and DISCORD_PLUGIN_TOKEN only connect processes inside the container: a random one is
used for each start unless you set them.
"""

from __future__ import annotations

import os
import secrets
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from collections.abc import Callable

WEFTLINE = "/usr/local/bin/weftline"
PLUGIN = "/opt/omh/discord_bot.py"
SCRIBE_PORT = 8790
STOP_GRACE = 10.0
READY_TIMEOUT = 60.0


def log(msg: str) -> None:
    print(f"omh-weftline: {msg}", file=sys.stderr, flush=True)


def weftline_port() -> int:
    raw = os.environ.get("WEFTLINE_PORT", "8787").strip()
    return int(raw) if raw.isdigit() else 8787


def wait_tcp(port: int, alive: Callable[[], bool], deadline: float) -> bool:
    while time.monotonic() < deadline and alive():
        with socket.socket() as s:
            s.settimeout(0.5)
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return True
        time.sleep(0.2)
    return False


def wait_healthz(port: int, alive: Callable[[], bool], deadline: float) -> bool:
    url = f"http://127.0.0.1:{port}/healthz"
    while time.monotonic() < deadline and alive():
        try:
            with urllib.request.urlopen(url, timeout=1) as resp:
                if resp.status == 200:
                    return True
        except OSError:
            pass
        time.sleep(0.2)
    return False


class Supervisor:
    def __init__(self) -> None:
        self.procs: list[tuple[str, subprocess.Popen[bytes]]] = []
        self.stopping = False

    def start(self, name: str, argv: list[str], env: dict[str, str]) -> subprocess.Popen[bytes]:
        log(f"starting {name}")
        proc = subprocess.Popen(argv, env=env)
        self.procs.append((name, proc))
        return proc

    def on_signal(self, signum: int, _frame: object) -> None:
        log(f"received {signal.Signals(signum).name}, stopping")
        self.stopping = True

    def stop_all(self) -> None:
        for _name, proc in reversed(self.procs):
            if proc.poll() is None:
                proc.terminate()
        deadline = time.monotonic() + STOP_GRACE
        for name, proc in reversed(self.procs):
            try:
                proc.wait(timeout=max(0.0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                log(f"{name} did not stop in {STOP_GRACE:.0f}s, killing it")
                proc.kill()
                proc.wait()

    def exited(self) -> tuple[str, int] | None:
        for name, proc in self.procs:
            code = proc.poll()
            if code is not None:
                return name, code
        return None


def main() -> int:
    internal = ("SCRIBE_TOKEN", "DISCORD_PLUGIN_TOKEN")
    if len(sys.argv) > 1:
        # weftline itself, such as `--check`: the config still names the internal tokens.
        env = dict(os.environ)
        for var in internal:
            env.setdefault(var, secrets.token_hex(24))
        os.execve(WEFTLINE, [WEFTLINE, *sys.argv[1:]], env)

    for var in ("SPOOL_URL", "SPOOL_WEFTLINE_TOKEN"):
        if not os.environ.get(var, "").strip():
            log(f"{var} is required")
            return 2

    env = dict(os.environ)
    for var in internal:
        env.setdefault(var, secrets.token_hex(24))
    env.setdefault("DISCORD_STATE_DIR", "/data/discord")
    # Fail before starting anything when the plugin's settings are wrong.
    from omh_discord.config import ConfigError, load_settings

    try:
        load_settings(env)
    except ConfigError as exc:
        log(str(exc))
        return 2

    # The plugin's loopback MCP server is reached by weftline core in this container only.
    env["SCRIBE_HOST"] = "127.0.0.1"
    env["SCRIBE_PORT"] = str(SCRIBE_PORT)
    port = weftline_port()
    env.setdefault("WEFTLINE_URL", f"ws://127.0.0.1:{port}/plugin/v1")
    config = env.get("WEFTLINE_CONFIG", "/etc/weftline/weftline.yaml")

    sup = Supervisor()
    signal.signal(signal.SIGTERM, sup.on_signal)
    signal.signal(signal.SIGINT, sup.on_signal)

    try:
        plugin = sup.start("plugin", [sys.executable, PLUGIN], env)
        if not wait_tcp(
            SCRIBE_PORT,
            lambda: not sup.stopping and plugin.poll() is None,
            time.monotonic() + READY_TIMEOUT,
        ):
            if sup.stopping:
                return 0
            log("the plugin did not open its MCP port")
            return 1
        core = sup.start("weftline", [WEFTLINE, "--config", config], env)
        if not wait_healthz(
            port,
            lambda: not sup.stopping and core.poll() is None,
            time.monotonic() + READY_TIMEOUT,
        ):
            if sup.stopping:
                return 0
            log(f"weftline did not answer /healthz on port {port}")
            return 1
        log("ready")

        while not sup.stopping:
            ended = sup.exited()
            if ended is not None:
                name, code = ended
                log(f"{name} exited with code {code}; stopping the other")
                return code or 1
            time.sleep(0.5)
        return 0
    finally:
        sup.stop_all()


if __name__ == "__main__":
    sys.exit(main())
