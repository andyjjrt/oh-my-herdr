# The `.omh/` contract

This page is the authoritative definition of what tools outside oh-my-herdr may read from and write
to `.omh/`. Other projects that integrate with oh-my-herdr follow this page; when they disagree with
it, this page (and the code it cites) wins. Anything not listed here is internal and may change in
any release.

Changing anything on this page is a breaking change for outside tools: it is called out in
`CHANGELOG.md`.

## Where `.omh/` is

One `.omh/` per repository, in the main checkout: `$OMH_DIR` if set, otherwise
`<git common dir>/../.omh` (`git rev-parse --path-format=absolute --git-common-dir`), so sessions in
linked worktrees share it. Outside git it is `<cwd>/.omh`.

## Session addresses

Events and `lead.json` name the lead session by its address: the herdr pane ID (`w1:p2`), or
`hc:<address>` for an hc terminal, or the literal `lead` (events) / `null` (`lead.json`) when the
session runs in neither. An address is live while `herdr pane get <pane>` succeeds or
`hc get --json <address>` does not report `gone`.

## `events.jsonl` (read)

Append-only JSON Lines, one object per line, never rotated or truncated. A reader keeps its own byte
offset and must not consume a last line that has no trailing newline yet.

Every line has `at` (ISO-8601), `run` (run ID, `_scout`, or `null`), `event`, and `session` (the
address of the session that logged it), plus the fields below. New event names and new fields may
appear; readers ignore what they do not know.

| `event` | Extra fields | When |
| --- | --- | --- |
| `draft` | `lines`, `digest` | `draft.md` was written |
| `approved` | `file`; `force: true` or `drop: true` when applicable | the draft became `plan.md` |
| `approval_rejected` | `digest` | an approval drop file was rejected |
| `bound` | `root` (the session's checkout) | a session became the run's lead |
| `unbound` | `root` | the session stopped leading the run |
| `wave_settled` | `wave`, `tasks` (`["T1=reported", …]`) | no worker of the wave is still busy |
| `alert` | `worker`, `task`, `phase`, `verdict` | a worker needs the lead (`blocked`, `stalled`, `idle-no-result`, `gone`, `overtime`) |
| `blocked_report` | `worker`, `task` | a worker reported `STATUS: BLOCKED` |
| `blocked_check` | `worker`, `task`, `check`, `result`, … | the optional blocked-screen check ran |
| `finished` | — | every gate passed and the lead finished the run |
| `closed` | `forced` | the run was closed |

## Run files (read)

Under `.omh/runs/<run>/`:

Files here are written to a dotfile beside them and renamed into place, so a reader sees either the
old or the new content, never part of a write.

- `draft.md` — the plan being drafted, until it is approved. Opaque markdown: oh-my-herdr never
  parses it, except that its first non-blank line (with leading `#`s removed) is shown as the run's
  title. Put any machine-readable lines after that first line.
- `plan.md` — the approved plan (the draft, moved here on approval); `plan.approved` holds its digest.
- `lead.json` — `{ "pane": <address or null>, "root": <checkout path> }` of the session leading the
  run; other keys may be present.
- `finished.json`, `closed.json` — present once the run is finished / closed.

**Digest** (`draftDigest`, `core/plan.ts`): 32-bit FNV-1a over the text with leading and trailing
whitespace removed (JavaScript `String.prototype.trim`), taken by Unicode code point: start at
`0x811c9dc5`, for each code point `h ^= cp; h = h * 0x01000193 mod 2^32`; written as 8 lowercase hex
digits. Examples: `""` → `811c9dc5`, `"a"` → `e40c292c`.

## Approval drop files (write)

To approve a run from outside, write its current draft digest to `.omh/approvals/<run>` (write a
temporary file and rename it into place). Names that start with `.` are ignored, so the temporary
file can sit in the same directory as `.<run>.tmp`. Running lead sessions poll this directory about every 7 s;
no session running means nothing happens until one starts.

- A session claims the file by renaming it, so exactly one session acts on it.
- The digest must match the run's current `draft.md`; otherwise the file is renamed to
  `<run>.rejected` and `approval_rejected` is logged. A closed run is rejected too.
- The session bound to the run approves it and keeps leading it. An unbound session approves a run
  it is drafting only when no other live session is bound to it. A run no live session is bound to
  is approved by whichever session claims it first, without binding it.
- Success logs `approved` (and `bound` if a session took the run on).

## `OMH_RUN` (start a lead for a run)

A lead session started with `OMH_RUN=<run>` in its environment binds itself to that run when it
starts (unless the run is closed) and writes `lead.json`, taking the run over from any other
session. Start such a session first, wait until `lead.json` names it, then drop the approval file,
and the bound session approves the run and starts working it.
