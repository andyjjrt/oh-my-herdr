#!/usr/bin/env python3
"""A fake oh-my-herdr lead for omh-bridge end-to-end tests on herdr-core (hc).

It stands in for `claude` + the oh-my-herdr plugin: no model, no quota. It reports its status to
hc with OSC 7501 (`ESC ] 7501 ; state=<idle|working|blocked|done|error> BEL`, extra fields joined
with `:` such as `kind=permission:state=blocked`), reads the prompts the bridge sends with
`hc send` from stdin, and acts on `.omh/` exactly as oh-my-herdr's `docs/external-contract.md`
says a lead does:

- triage prompt  -> writes one draft (`runs/<run>/draft.md` with a `covers:` line) and logs `draft`
- revise prompt  -> rewrites that draft and logs `draft` again
- `/omh close <run> force` -> writes `closed.json` and logs `closed`
- started with OMH_RUN=<run> -> writes `runs/<run>/lead.json`, then claims `approvals/<run>`
  like `pollApprovals`: a matching digest moves draft.md to plan.md and logs `approved`, then the
  run "works" (`wave_settled`) and finishes (`finished.json`, `finished`); a bad digest or a
  missing draft renames the file to `<run>.rejected` and logs `approval_rejected`.

A prompt containing FAKE_BLOCK makes it report `kind=permission:state=blocked`.
It logs what it does to `<.omh>/fake-lead-<terminal>.log`.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone

# JavaScript String.prototype.trim whitespace (WhiteSpace + LineTerminator).
JS_WS = set(
    "\t\n\v\f\r             "
    "     　﻿"
)
ID = r"[A-Za-z0-9._-]+"


def js_trim(s: str) -> str:
    a, b = 0, len(s)
    while a < b and s[a] in JS_WS:
        a += 1
    while b > a and s[b - 1] in JS_WS:
        b -= 1
    return s[a:b]


def draft_digest(text: str) -> str:
    """core/plan.ts draftDigest: 32-bit FNV-1a over trim(text), by code point."""
    h = 0x811C9DC5
    for ch in js_trim(text):
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}"


def resolve_omh_dir() -> str:
    if os.environ.get("OMH_DIR"):
        return os.environ["OMH_DIR"]
    root = os.getcwd()
    try:
        top = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=True)
        root = top.stdout.strip() or root
        common = subprocess.run(
            ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
            capture_output=True, text=True, check=True, cwd=root,
        ).stdout.strip().rstrip("/")
    except (OSError, subprocess.CalledProcessError):
        common = ""
    main = common[: -len("/.git")] if common.endswith("/.git") else root
    return os.path.join(main, ".omh")


TERMINAL = os.environ.get("HC_TERMINAL_ID")
SESSION = f"hc:{TERMINAL}" if TERMINAL else "lead"
TAG = re.sub(r"[^A-Za-z0-9_-]", "_", SESSION)
OMH = resolve_omh_dir()
ROOT = os.getcwd()
LOCK = threading.Lock()


def log(msg: str) -> None:
    os.makedirs(OMH, exist_ok=True)
    with open(os.path.join(OMH, f"fake-lead-{TERMINAL or 'none'}.log"), "a", encoding="utf-8") as f:
        f.write(f"{datetime.now(timezone.utc).isoformat()} {msg}\n")


def report(state: str, kind: str | None = None) -> None:
    record = f"kind={kind}:state={state}" if kind else f"state={state}"
    with LOCK:
        sys.stdout.write(f"\x1b]7501;{record}\x07")
        sys.stdout.flush()


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def event(run: str, name: str, **detail) -> None:
    line = json.dumps({"at": now(), "run": run, "event": name, "session": SESSION, **detail})
    os.makedirs(OMH, exist_ok=True)
    with open(os.path.join(OMH, "events.jsonl"), "a", encoding="utf-8") as f:
        f.write(line + "\n")
    log(f"event {name} {run}")


def run_dir(run: str) -> str:
    d = os.path.join(OMH, "runs", run)
    os.makedirs(d, exist_ok=True)
    return d


def write(path: str, text: str) -> None:
    tmp = f"{path}.tmp-{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def write_draft(run: str, markdown: str) -> None:
    write(os.path.join(run_dir(run), "draft.md"), js_trim(markdown) + "\n")
    write(os.path.join(OMH, "current-run"), run + "\n")
    event(run, "draft", lines=len(js_trim(markdown).split("\n")), digest=draft_digest(markdown))


def triage(prompt: str) -> None:
    requests = re.findall(rf"requests/({ID})\.md", prompt)
    if not requests:
        log(f"triage prompt not understood: {prompt!r}")
        return
    run = f"{datetime.now().strftime('%Y%m%d')}-fake-{requests[0]}"
    md = f"# Fake plan for {requests[0]}\n\ncovers: {', '.join(requests)}\n\nowns: src/{requests[0]}\n\nOne task per request.\n"
    write_draft(run, md)


def revise(prompt: str) -> None:
    run = os.environ.get("OMH_RUN", "").strip()
    if not run:
        m = re.search(rf"run ({ID})", prompt)
        if not m:
            log(f"revise prompt not understood: {prompt!r}")
            return
        run = m.group(1)
    path = os.path.join(run_dir(run), "draft.md")
    if not os.path.exists(path):
        log(f"revise: no draft for {run}")
        return
    with open(path, encoding="utf-8") as f:
        md = f.read()
    write_draft(run, md + f"\nRevised at {now()}.\n")


def close(run: str) -> None:
    write(os.path.join(run_dir(run), "closed.json"), json.dumps({"at": now(), "forced": True}) + "\n")
    event(run, "closed", forced=True)


def execute(run: str) -> None:
    """pollApprovals for the run this session is bound to, then work it."""
    approvals = os.path.join(OMH, "approvals")
    drop = os.path.join(approvals, run)
    while True:
        time.sleep(0.3)
        if not os.path.isfile(drop):
            continue
        claimed = f"{drop}.claimed-{TAG}"
        try:
            os.rename(drop, claimed)
        except OSError:
            continue
        with open(claimed, encoding="utf-8") as f:
            digest = f.read().strip()
        draft = os.path.join(run_dir(run), "draft.md")
        closed = os.path.exists(os.path.join(run_dir(run), "closed.json"))
        text = open(draft, encoding="utf-8").read() if os.path.exists(draft) else None
        if closed or text is None or draft_digest(text) != digest:
            os.replace(claimed, os.path.join(approvals, f"{run}.rejected"))
            event(run, "approval_rejected", digest=digest)
            continue
        os.remove(claimed)
        plan = os.path.join(run_dir(run), "plan.md")
        os.replace(draft, plan)
        write(os.path.join(run_dir(run), "plan.approved"), digest + "\n")
        event(run, "approved", file=plan)
        report("working")
        time.sleep(0.5)
        event(run, "wave_settled", wave=1, tasks=["T1=reported"])
        time.sleep(0.3)
        write(os.path.join(run_dir(run), "finished.json"), json.dumps({"at": now()}) + "\n")
        event(run, "finished")
        report("idle")


def main() -> None:
    log(f"start cwd={ROOT} omh={OMH} OMH_RUN={os.environ.get('OMH_RUN')}")
    bound = os.environ.get("OMH_RUN", "").strip() or None
    if bound and not os.path.exists(os.path.join(run_dir(bound), "closed.json")):
        write(os.path.join(run_dir(bound), "lead.json"), json.dumps({"pane": SESSION, "root": ROOT}) + "\n")
        threading.Thread(target=execute, args=(bound,), daemon=True).start()
    report("idle")
    for raw in sys.stdin:
        prompt = raw.strip()
        if not prompt:
            continue
        log(f"prompt {prompt!r}")
        report("working")
        if "FAKE_BLOCK" in prompt:
            report("blocked", "permission")
            continue
        m = re.match(rf"/omh close ({ID})", prompt)
        if m:
            close(m.group(1))
        elif "requests/" in prompt and "omh_status draft" in prompt:
            triage(prompt)
        elif "/ulw" in prompt and "OMH_RUN" in prompt:
            revise(prompt)
        else:
            log("prompt ignored")
        report("idle")


if __name__ == "__main__":
    main()
