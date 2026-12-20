"""Entrypoint of the omh-weftline image: weftline core, the scribe tool server and the Discord bot.

Checks the Discord settings, then starts scribe (MCP tool server on 127.0.0.1:8790, for the
projects in DISCORD_PROJECTS under SPOOL_ROOT, default omh), then weftline core, then the Discord
bot once core answers /healthz. Without DISCORD_BOT_TOKEN only scribe and core run (SCRIBE_PROJECTS
is required and names the projects), which is of use only to a front end of your own.
If any of them exits, the others are stopped and the container exits, so the container's restart
policy restarts them together. SIGTERM / SIGINT stop them in reverse order.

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
SCRIBE = "/opt/omh/scribe.py"
DISCORD_MODULE = "omh_discord"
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
    discord_on = bool(env.get("DISCORD_BOT_TOKEN", "").strip())
    if discord_on:
        env.setdefault("DISCORD_STATE_DIR", "/data/discord")
        # Fail before starting anything when the bot's settings are wrong.
        from omh_discord.config import ConfigError, load_settings

        try:
            settings = load_settings(env)
        except ConfigError as exc:
            log(f"Discord: {exc}")
            return 2
        # scribe writes only to the projects that have a channel.
        env["SCRIBE_PROJECTS"] = ",".join(settings.projects)
        env["SPOOL_ROOT"] = settings.spool_root
    else:
        if not env.get("SCRIBE_PROJECTS", "").strip():
            log("SCRIBE_PROJECTS is required when DISCORD_BOT_TOKEN is not set")
            return 2
        log("DISCORD_BOT_TOKEN is not set: no front end, only weftline core and scribe")
    projects = env.get("SCRIBE_PROJECTS", "").strip()
    env["SCRIBE_HOST"] = "127.0.0.1"
    env["SCRIBE_PORT"] = str(SCRIBE_PORT)
    port = weftline_port()
    env.setdefault("WEFTLINE_URL", f"ws://127.0.0.1:{port}/plugin/v1")
    config = env.get("WEFTLINE_CONFIG", "/etc/weftline/weftline.yaml")

    sup = Supervisor()
    signal.signal(signal.SIGTERM, sup.on_signal)
    signal.signal(signal.SIGINT, sup.on_signal)

    try:
        scribe = sup.start("scribe", [sys.executable, SCRIBE], env)
        if not wait_tcp(SCRIBE_PORT, lambda: not sup.stopping and scribe.poll() is None, time.monotonic() + READY_TIMEOUT):
            if sup.stopping:
                return 0
            log("scribe did not start")
            return 1
        core = sup.start("weftline", [WEFTLINE, "--config", config], env)
        if not wait_healthz(port, lambda: not sup.stopping and core.poll() is None, time.monotonic() + READY_TIMEOUT):
            if sup.stopping:
                return 0
            log(f"weftline did not answer /healthz on port {port}")
            return 1
        if discord_on:
            sup.start("discord", [sys.executable, "-m", DISCORD_MODULE], env)
        log(f"ready (projects: {projects}" + (", with Discord)" if discord_on else ")"))

        while not sup.stopping:
            ended = sup.exited()
            if ended is not None:
                name, code = ended
                log(f"{name} exited with code {code}; stopping the others")
                return code or 1
            time.sleep(0.5)
        return 0
    finally:
        sup.stop_all()


if __name__ == "__main__":
    sys.exit(main())
