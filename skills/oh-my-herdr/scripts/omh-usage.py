#!/usr/bin/env python3
"""Count the tokens of an oh-my-herdr run from the agents' own session logs. Read-only.

Request (JSON on stdin):
  since   skip log files last written before this time (ms)
  dirs    {"claude": [...], "pi": [...], "agy": [...]}  log folders per format (senpi writes pi's)
  tasks   {"<key>": {"brief": "<absolute path of brief.md>", "since": ms}}  older prompts are another run's
  leads   [{"log": "<transcript>", "marks": [{"at": ms, "key": "<key>" | null}]}]

Answer (JSON on stdout):
  tasks   {"<key>": {"prompts": n, "models": MODELS}}   only tasks whose prompt was found
  leads   {"<key>": MODELS}
  read    the lead logs that could be read
  MODELS  {"<model>": {"input", "cache_read", "cache_write", "output", "responses"}}

A worker's log is matched by the prompt omh sent it, which names the brief. Everything after that
prompt belongs to the task until the next such prompt (a worker may be reused). In a lead's log,
a response belongs to the first mark at or after it. A subagent's log follows its parent's.
"""

import bisect
import json
import os
import re
import sys
from datetime import datetime

HANDOFF = re.compile(r"\s*(?:<USER_REQUEST>\s*)?(?:<hc\b[^>]*>\s*)?Your task is in (.+?/brief\.md): read it and do it")
NEEDLE = b"Your task is in "


def millis(value):
    if isinstance(value, (int, float)):
        return float(value)
    try:
        # Older Pythons take exactly 3 or 6 decimals and no "Z".
        iso = re.sub(r"\.(\d+)", lambda m: "." + m.group(1)[:3].ljust(3, "0"), str(value)).replace("Z", "+00:00")
        return datetime.fromisoformat(iso).timestamp() * 1000
    except ValueError:
        return None


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b.get("text") or "" for b in content if isinstance(b, dict) and b.get("type") == "text")
    return ""


def row(model, *counts):
    return model or "unknown", [c if isinstance(c, (int, float)) else 0 for c in counts]


def parse_claude(e):
    """-> ("prompt", at, text) | ("usage", at, id, (model, counts)) | None"""
    m = e.get("message")
    if not isinstance(m, dict):
        return None
    at = millis(e.get("timestamp"))
    if e.get("type") == "user":
        return "prompt", at, text_of(m.get("content"))
    u = m.get("usage")
    if e.get("type") != "assistant" or not isinstance(u, dict) or m.get("model") == "<synthetic>":
        return None
    # One response is written as several lines, and a resumed session copies old ones.
    uid = (m.get("id"), e.get("requestId")) if m.get("id") else None
    return "usage", at, uid, row(m.get("model"), u.get("input_tokens"), u.get("cache_read_input_tokens"), u.get("cache_creation_input_tokens"), u.get("output_tokens"))


def parse_pi(e):
    m = e.get("message")
    if not isinstance(m, dict):
        return None
    at = millis(e.get("timestamp"))
    if m.get("role") == "user":
        return "prompt", at, text_of(m.get("content"))
    u = m.get("usage")
    if m.get("role") != "assistant" or not isinstance(u, dict):
        return None
    uid = ("pi", m["responseId"]) if m.get("responseId") else None
    return "usage", at, uid, row(m.get("model"), u.get("input"), u.get("cacheRead"), u.get("cacheWrite"), u.get("output"))


def parse_agy(e):
    at = millis(e.get("created_at"))
    if e.get("type") == "USER_INPUT":
        return "prompt", at, text_of(e.get("content"))
    if e.get("type") != "PLANNER_RESPONSE" or e.get("output_tokens") is None:
        return None
    uid = ("agy", e["response_id"]) if e.get("response_id") else None
    return "usage", at, uid, row(e.get("model"), e.get("input_tokens"), e.get("cache_read_tokens"), 0, e.get("output_tokens"))


PARSERS = {"claude": parse_claude, "pi": parse_pi, "agy": parse_agy}


def log_files(kind, folder, since):
    for base, _, names in os.walk(folder):
        for name in names:
            if not (name == "transcript_full.jsonl" if kind == "agy" else name.endswith(".jsonl")):
                continue
            path = os.path.join(base, name)
            try:
                mtime = os.stat(path).st_mtime * 1000
            except OSError:
                continue
            if mtime >= since:
                yield mtime, path


def events(kind, data):
    for line in data.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        ev = PARSERS[kind](e) if isinstance(e, dict) else None
        if ev is not None:
            yield ev


def read(path):
    try:
        with open(path, "rb") as f:
            return f.read()
    except OSError:
        return None


def parent_log(path):
    """<dir>/<session>/subagents/…/agent-x.jsonl -> <dir>/<session>.jsonl"""
    head, sep, _ = path.partition("/subagents/")
    return head + ".jsonl" if sep else None


def add(models, usage):
    model, counts = usage
    m = models.setdefault(model, {"input": 0, "cache_read": 0, "cache_write": 0, "output": 0, "responses": 0})
    for field, n in zip(("input", "cache_read", "cache_write", "output"), counts):
        m[field] += n
    m["responses"] += 1


def main():
    req = json.load(sys.stdin)
    since = req.get("since") or 0
    by_brief = {t["brief"]: (key, t.get("since") or 0) for key, t in req.get("tasks", {}).items()}
    marks = {}
    for lead in req.get("leads", []):
        marks[os.path.realpath(lead["log"])] = sorted(((m["at"], m["key"]) for m in lead["marks"]), key=lambda m: m[0])

    tasks, leads, lead_logs = {}, {}, []
    seen = set()
    timelines = {}  # worker log -> [(at, task key or None)], for its subagents

    found = {}
    for kind, folders in req.get("dirs", {}).items():
        for folder in folders:
            for mtime, path in log_files(kind, folder, since):
                found[os.path.realpath(path)] = (mtime, kind)
    for path in marks:
        found.setdefault(path, (0, "claude"))
    # Parents before their subagents; originals before the sessions resumed from them.
    order = sorted(found, key=lambda p: ("/subagents/" in p, found[p][0], p))

    def take(ev, bucket):
        uid = ev[2]
        if uid is not None:
            if uid in seen:
                return
            seen.add(uid)
        if bucket is not None:
            add(bucket, ev[3])

    def lead_bucket(log, at):
        if at is None:
            return None
        ms = marks[log]
        i = bisect.bisect_left([m[0] for m in ms], at)
        if i == len(ms) or ms[i][1] is None:
            return None
        return leads.setdefault(ms[i][1], {})

    for path in order:
        kind = found[path][1]
        parent = parent_log(path)
        data = None
        if path in marks:
            data = read(path)
            if data is None:
                continue
            lead_logs.append(path)
            for ev in events(kind, data):
                if ev[0] == "usage":
                    take(ev, lead_bucket(path, ev[1]))
            continue
        inherits = parent is not None and (parent in marks or parent in timelines)
        data = read(path)
        if data is None or (NEEDLE not in data and not inherits):
            continue
        key, started, timeline = None, False, []
        for ev in events(kind, data):
            if ev[0] == "prompt":
                m = HANDOFF.match(ev[2])
                if m:
                    started = True
                    key, from_ = by_brief.get(m.group(1), (None, 0))
                    if ev[1] is not None and ev[1] < from_:
                        key = None
                    timeline.append((ev[1] or 0, key))
                    if key is not None:
                        tasks.setdefault(key, {"prompts": 0, "models": {}})["prompts"] += 1
            elif started:
                take(ev, tasks[key]["models"] if key is not None else None)
            elif inherits and parent in marks:
                take(ev, lead_bucket(parent, ev[1]))
            elif inherits:
                spans = timelines[parent]
                i = bisect.bisect_right([s[0] for s in spans], ev[1] or 0) - 1
                owner = spans[i][1] if i >= 0 else None
                take(ev, tasks[owner]["models"] if owner is not None else None)
        if timeline:
            timelines[path] = timeline

    json.dump({"tasks": tasks, "leads": leads, "read": lead_logs}, sys.stdout)


if __name__ == "__main__":
    main()
