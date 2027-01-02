# Architecture

This guide explains how `oh-my-herdr` works under the hood — how the shared core talks to Claude Code and opencode, how workers are tracked and woken up, and how everything is stored on disk in `.omh/`.

At a high level, `oh-my-herdr` splits responsibility into two clean layers:
- The **skill** (`skills/oh-my-herdr/`) teaches the lead model *how* to plan, delegate, verify, and gate work.
- The **host adapter** (`claudecode/` or `opencode/`, backed by `core/`) handles all the bookkeeping: exposing `omh_*` tools, launching and watching workers, enforcing guards, and waking the lead whenever something needs attention.

Everything durable lives as plain files under `.omh/`. If the plugin reloads or restarts, it rebuilds its in-memory state straight from `.omh/`.

---

## Repository structure: three parts, two hosts

The codebase is organized into three parts:

- **`core/`** — Host-neutral orchestration logic: actions, routing, worker state machine, planning, formatting, config, quota, `herdr`/`hc` CLIs, and the `Engine` interface in `core/host.ts`. Imports zero host SDKs.
- **`skills/`** — The shared `oh-my-herdr` skill and its assets (`agents.json`, `config.default.json`, role preambles, `omh-watch.py`), plus the bundled `herdr` and `herdr-core` skills.
- **`claudecode/` & `opencode/`** — Thin host adapters that wire each host's plugin API to `Engine`:
  - Claude Code: `claudecode/hooks/lib/engine.ts` + `claudecode/hooks/register.tsx`
  - opencode V2: `opencode/src/server/engine.ts` + `opencode/src/server/index.ts`

> **Why `scripts/sync.ts` exists:** `.claude-plugin/marketplace.json` points Claude Code at `./claudecode`, and Claude Code copies only that directory on install. To keep `claudecode/` self-contained, `bun scripts/sync.ts` mirrors `core/` (with a generated header) and `skills/` into `claudecode/` and writes `claudecode/types/index.d.ts`. Run `bun scripts/sync.ts --check` in CI or before committing to verify nothing drifted. `opencode/` imports `core/` and `skills/` directly.

---

## System overview

![oh-my-herdr system overview](../assets/diagrams/architecture-overview.svg)

*(The diagram shows Claude Code; opencode has the exact same shape, wired through `opencode/src/server/index.ts` and `engine.ts`, waking the lead via `session.synthetic`.)*

### Module map

| Module | Responsibility |
| --- | --- |
| `core/host.ts` | The `Engine` contract implemented by both host adapters. |
| `claudecode/hooks/register.tsx` | Claude Code wiring: tools, commands, status UI, guards. Dormant outside herdr/hc and in worker panes (`OMH_ROLE=worker`). |
| `claudecode/hooks/lib/engine.ts` | Claude Code implementation of `Engine`. |
| `opencode/src/server/index.ts` | opencode V2 wiring: tools, commands, guards, auto-continue, compaction, timers. Dormant in worker panes. |
| `opencode/src/server/engine.ts` | opencode implementation of `Engine` (node fs, child processes, timers, fetch, `ctx.storage`). |
| `core/actions.ts` | Implementations of every tool and command: dispatch, spawn, collect, status, check, teardown. |
| `core/runtime.ts` | Live orchestration: watchers, timers, alerts, wake-ups, quota refreshes, and reload reconciliation. |
| `core/settle.ts` | Pure worker state machine. |
| `core/route.ts` · `core/quota.ts` | Category → profile routing with quota checks and reviewer family diversity ([quota.md](quota.md)). |
| `core/subagent.ts` | Subagent status mapping and report contract. |
| `core/backend.ts` | Picks `herdr` vs `hc` for new pane workers and routes calls by pane ID. |
| `core/worktree.ts` | Creates or reuses a run's linked git worktree (and a `/omh review` PR's detached commit worktree), checks uncommitted tracked changes, runs the optional setup command, and starts/waits for a new lead on `herdr` or `hc`. |
| `core/pr.ts` | PR link parsing (GitHub / GitHub Enterprise, Azure DevOps cloud and Server), git remote matching against `origin` and `upstream`, git-based PR fetch into omh-owned refs, and optional metadata (`gh`; or `curl` with `AZURE_DEVOPS_EXT_PAT`, git's own credential or an `az login` token). |
| `core/review.ts` | Deterministic half of `/omh review`: `.omh/review.md` parsing and path risk classification, reviewer JSON validation (stage 1, stage 2, red recheck), decisions (validation, citation verification, `lean` isolation), copyable author homework, `file:line` citation verification, and one-page brief rendering. |
| `core/review-run.ts` | `/omh review` orchestration: fetch PR, detached commit worktree, classify diff, copy approved plans for stage 2, isolated read-only reviewer terminals (stage 1 -> stage 2 -> red recheck), decision merge and citation verification, saved briefs/homework/findings under `.omh/reviews/`, one-line notices, lookup by PR number/id, and the unread-review state. |
| `core/review-talk.ts` | Interactive read-only discussion for a saved review (`/omh review <number\|id>`): builds its prompt, prepares `in-<id>/talk/`, launches the reviewer terminal in a `talk-<n>` tab, tracks `out-<id>/reply.md`, and marks the review opened. |
| `core/herdr.ts` · `core/hc.ts` | Wrappers for the `herdr` and `hc` CLIs (`hc:<address>` identifies `hc` workers). |
| `core/layout.ts` | Places new `herdr` pane workers into tabs and grid splits. |
| `core/diagnose.ts` | Figures out *why* a worker stopped (from screen text or subagent output). |
| `core/blocked-check.ts` | Asks Jev (TypeSafe) whether a `blocked` pane worker's screen really needs a person: URL validation, request/parse, and a 2 s HTTP client that never throws and keeps the key out of returned reasons. |
| `core/plan.ts` · `core/files.ts` | Plan parsing, task status, ownership predicates, and `.omh/` file I/O. |
| `core/text.ts` · `core/md.ts` | Human- and lead-readable formatting for wake-ups, status summaries, and tables. |

---

## Lifecycle of a run

![Sequence diagram of one oh-my-herdr run](../assets/diagrams/run-lifecycle.svg)

The lead never sits idle burning tokens inside a turn. After dispatching scouts or a wave, it ends its turn; the adapter watches in the background and wakes the lead with a single consolidated prompt once a wave settles, all scouts return, or a worker needs help. Wake-ups are persisted in `$.state`, so nothing is lost across a reload.

---

## Multiple runs and session binding

You can have multiple runs in flight at once without them colliding:

- Each `omh_status draft` with a new `name` creates its own directory under `.omh/runs/`.
- `/omh runs` lists every run (`draft`, `approved`, `running`, `finished`, `closed`) along with its lead and directory.
- `/omh approve [run] [here] [force]` approves a run (by full ID or suffix). By default it hands the run to a **new lead in a linked git worktree**, leaving this session unbound and free to plan the next run. `here` binds this session in its current checkout; `force` takes the run over in this session and implies `here`; `worktree.on_approve: false` makes `here` the default.

### How binding works
A session follows **one** run at a time:
- **Unbound session:** Follows `.omh/current-run` (set when a new draft is created), unless that run's `lead.json` belongs to another live pane — in which case the unbound session ignores it so live runs are never accidentally shared.
- **Bound session:** Stores `{ run, root }` in `$.state.bound` (persisted across reloads), where `root` is the session's git toplevel. Binding happens via `/omh approve ... here` (`bindRun`) or `OMH_RUN` on a fresh boot (ignored if already bound or if `closed.json` exists).

Key rules:
- A bound session re-approves its own run in place. Approving another run by default hands it to a new worktree lead and keeps this session's binding. Binding this session to another run (`here` / `force`) is refused until its current run is finished or closed.
- Drafting a new `name` from a bound session writes the draft without disturbing your current binding or `current-run`.
- **Another live lead:** Default `/omh approve <run>` on a run held by another live pane leaves the work to that lead when it has a pending draft (drops the approval file for it) and refuses otherwise. `force` (`/omh approve <run> force`, which implies `here`) takes the run over in this session: it rewrites `lead.json` and wakes the old lead on its next refresh to drop its binding.
- **Remote close:** Closing a run from another session (`/omh close <run> force`) unbinds the owning session on its next refresh/poll, wakes it once, and removes its `status.json`. When the run's lead was in a linked worktree, `close` prints the worktree's path and branch and leaves it in place.
- **Git stays yours:** `oh-my-herdr` creates a linked worktree only when `/omh approve` hands a run off; it never merges, resets, or prunes, and removes a worktree and its branch only when the user runs `/omh clean <run>` (`core/clean.ts`), which refuses anything that could lose work. `finish` and `close` only write `finished.json` / `closed.json` (and `close` tears down that run's workers). `.omh/` itself resolves centrally to the main checkout via `git rev-parse --git-common-dir` (overridable with `OMH_DIR`), so linked worktrees share run state automatically.

### The approve handoff

`approveRun` in `core/actions.ts` routes `/omh approve`:

1. Session bound to this run: approve in place, unchanged.
2. `here`, `force`, or `worktree.on_approve: false`: bind this session and approve (`approveHere`, the original flow).
3. Not a git repo or no usable backend: approve in this session with a one-line note saying why.
4. Another live lead owns the run: with a non-empty `draft.md`, write `.omh/approvals/<run>` for that lead and start nothing; without a draft, refuse and name the lead.
5. Otherwise: worktree handoff.

The handoff does its fast checks synchronously, then answers `opening worktree for <run>...` plus a background function the host runs (Claude Code reports through `$.ui.toast` and log, and appends the result to the conversation so the model knows the run is handed off; opencode queues synthetic messages with `resume: false`). Until the run has a `plan.json`, `omh_status` shows it as drafted or approved, and an unbound session's `omh_status` lists the runs other sessions lead:

- **Fast checks:** run exists, not closed or finished; has `draft.md` or `plan.md` (an edited, unapproved `plan.md` with no draft is re-approved through the existing `approvePlan` path); no uncommitted changes in tracked files (lists up to 10, suggests committing or `/omh approve <run> here`); untracked files only add a note; an existing worktree for the run skips the dirty check.
- **Launch lock:** an atomic `mkdir` at `runs/<run>/.launch.lock` (stale after 45 minutes, released in `finally`) stops two sessions or a double command from launching the same run twice; the second is told a worktree lead is already opening.
- **Background launch:** `ensureWorktree` creates or reuses `<worktree.directory>/<repo>/<run>` on branch `omh/<run>` from the current `HEAD` (or attaches an existing branch); Claude trust preflight when the lead command is `claude`; `worktree.setup` on every launch; `startLead` starts the lead on the resolved backend with `OMH_RUN=<run>`, an absolute `OMH_DIR`, and no `OMH_ROLE=worker`; `waitForLead` waits for `lead.json` to name it. A trust or login prompt is reported once and left open (waiting up to 10 minutes); on `gone` or timeout the launched terminal is closed and the worktree kept for a retry.
- **Approval through the existing contract:** write `.omh/approvals/<run>` with the draft digest captured before launch (if `draft.md` changed meanwhile, nothing is approved), then wait up to 30 s for `plan.approved` or `<run>.rejected`; the new lead's own `pollApprovals` claims the file and approves itself. When the run already has an approved `plan.md` and no draft, the new lead gets a direct wake prompt instead. Success clears `.omh/current-run` if this session is unbound and it still names this run.

The new lead sees only the plan, not the conversation that drafted it, so the skill requires self-contained drafts.

### The worker handoff prompt
When dispatching, the prompt itself tells the worker how to report back — so it doesn't rely solely on `brief.md`:
> `Your task is in <brief.md>: read it and do it. You own: <files>. When you are finished, or cannot continue, write your report to <result.md> (…), then reply with exactly one line: DONE <result.md> or BLOCKED <one-sentence reason>.`

Scouts are explicitly marked read-only, and subagents are told their final reply *is* the report (which the adapter saves to `result.md`). `brief.md` repeats the same contract under "How to report back".

---

## Multiple leads sharing one `.omh/`

When multiple leads run against the same project, they share `.omh/` (including `agents/`). Ownership of every worker is decided by a single predicate — `ownsWorker(w, p, sessionRun, lead)` in `core/files.ts`:

- Every worker file written by `spawn`, `startSubagent`, or `dispatch` records `lead` using `leadId()` from `core/runtime.ts` (the session's `herdr` pane ID, or `hc:<terminal>`).
- A worker belongs to this session if and only if its `lead` matches this session's `leadId()` (regardless of `cwd` or `run`). If a lead restarts in a brand-new pane, its old workers are treated as foreign (though `omh_teardown <name>` can still target them explicitly).
- When a task finishes (verified, abandoned, or collected), `freeWorker` clears `run`, `task`, and `task_dir` from both `$.state` and the agent file so no stale run lingers.
- Reload reconciliation, nameless `omh_teardown`, and worker reuse only touch owned workers; dispatch only reuses owned workers whose `cwd` matches this session's root (`ownedNames({ usableHere: true })`). Dead panes aren't counted against `max_concurrent`.
- A bound lead namespaces its scouts under `runs/_scout/<tag>-<id>` (where `<tag>` is `r` + 4 chars); `omh_collect`, `abandon`, and `recheck` accept either the plain or tagged ID.
- Events in `events.jsonl` record `leadId()` as `session`.

*Known limits:* Outside `herdr`/`hc`, no `lead` ID is recorded and `current-run` is shared; two unbound sessions share `current-run` for drafts; two leads in the same checkout share its working files; a bound session's top-level status write can be stale.

---

## External approvals (drop file)

External integrations (such as a future inbox or Discord plugin) can approve a draft by dropping a file at `.omh/approvals/<run>` containing the draft's digest. Each session's poller handles it as follows:

- **Bound or drafting session:** Claims the file (renames to `<run>.claimed-<session>`), calls `approveRun` for its run, and wakes itself when bound.
- **Unowned run:** Any poller can approve it without binding (writes `plan.md` and logs the event). Whoever later runs `/omh approve <id>` hands it off or binds it.
- **Held by another live lead:** Left untouched.
- **Invalid digest or closed run:** Renamed to `<run>.rejected`.

The `/omh approve` worktree handoff reuses this contract unchanged: it starts a session with `OMH_RUN=<run>`, waits for `lead.json` to name it, then drops `.omh/approvals/<run>` holding the draft digest; the new lead's poller claims the file and approves the run for itself.

---

## Dispatch pipeline

![Dispatch pipeline](../assets/diagrams/dispatch-pipeline.svg)

Pane workers stay warm and are reused for future tasks on the same profile; subagents run a single task and exit. New `herdr` panes are placed into `omh-workers` tabs up to `max_panes_per_tab` per tab ([configuration.md](configuration.md#worker-tabs)).

---

## Worker state machine

Both pane workers and subagents follow the same pure state machine in `core/settle.ts` — only the source of status events differs:

![Worker state machine](../assets/diagrams/worker-state-machine.svg)

Overtime is not a phase. It is an attention alert layered on `dispatched` and `running`: when a task passes its `max_task_minutes` limit, the lead is woken with an `overtime` diagnosis while the worker keeps running and its phase stays the same. It uses its own `overtime:<worker>` timer, separate from the stall `tick:<worker>` timer, and the `extend` event moves the due time out without changing the phase. A blocked worker keeps its due time but stops the timer; when it reports working again, the due is re-armed from where it stood.

| | Pane worker | Subagent worker |
| --- | --- | --- |
| **Status source** | `herdr` event stream or `hc events` (`skills/oh-my-herdr/scripts/omh-watch.py`) | Host subagent API (`$.subagent.list()` in Claude Code, `session.execution.*` in opencode) |
| **Completion** | Idle or done on screen | `turn.complete` (Claude Code) or child execution event (opencode) |
| **Report** | Writes `result.md` and replies `DONE <path>` | Final assistant reply, saved to `result.md` by the adapter |
| **Diagnosis input** | Terminal screen text | Status, end reason, and reply text |

### Diagnoses and wake-up coalescing
- Entering `blocked`, `stalled`, `idle_no_result`, or `gone` wakes the lead immediately with a diagnosis: `quota-exhausted`, `permission-prompt`, `config-error`, `crashed`, `interrupted`, `no-status-report` (an `hc` startup timeout where an older agent never emitted OSC 7501), or `unknown`.
- With `blocked_check` enabled ([configuration.md](configuration.md#blocked-check-blocked_check)), a pane worker's `blocked` alert is first judged by Jev: a probability strictly below `false_alarm_below` holds it silently and re-checks every 30 s (remembered across reload via `blockedHold`); a probability at or above the threshold or any error or timeout wakes the lead at once, and a worker still `blocked` after the third re-check always wakes it. Subagents and the other alerts are not checked.
- Overtime does not change the phase: a worker that stays `dispatched` or `running` past its limit wakes the lead with an `overtime` diagnosis. The reminder repeats every limit; `omh_status extend` pushes the next check out, and a stale reminder is dropped when the task has moved on.
- Because watchers only stream *changes*, the adapter queries live pane status before declaring a worker `stalled`. (`omh_status recheck` triggers the same check on demand for the worker currently named in `dispatch.json`.)
- herdr reports an agent back at its prompt as `done` even while commands it started in the background still run (agy). Before calling a worker `idle-no-result`, the adapter checks its screen against the agent's `background` patterns and keeps waiting while they match, up to `background_seconds` (10 minutes by default). After that the lead is woken with `background-running`, since the command may be hung.
- A `result.md` whose worker is still running or `blocked` counts as a draft: it neither settles the wave nor hides the dialog.
- A report that starts with `STATUS: BLOCKED` wakes the lead at once instead of waiting for the wave.
- In Claude Code, wake-ups raised during the lead's own turn wait until that turn ends, so the checks below run against what the lead just did. opencode queues them right away.
- Wake-ups debounce for **1.5 seconds** to batch simultaneous events into one prompt. Right before sending, stale alerts (e.g. a worker that resumed or was torn down) are dropped, and wave tables are rebuilt from live state.

---

## Built-in guards

- **File ownership:** While a task is active, writes (`Edit`, `Write`, `NotebookEdit`, or `edit`/`write`/`patch` in opencode) to files listed in its `owns` are blocked for everyone except the owning worker. Paths are resolved relative to the session's git toplevel (`paths().root`).
- **Plan approval:** `omh_status plan` is blocked until you approve the draft with `/omh approve` (which promotes `draft.md` to `plan.md` and records its digest). Editing `plan.md` requires re-approval.
- **Wave gates:** A wave cannot be dispatched until every earlier wave's gate has been marked passed.

---

## `.omh/` directory layout

```text
.omh/
├── config.json                  optional project-level config
├── current-run                  run ID followed by an unbound session
├── status.json                  summary for custom status lines (current run + `runs` + `overview`)
├── tab.json                     omh-workers tabs for an unbound session
├── events.jsonl                 append-only lifecycle log (one JSON object per line)
├── lead-marks.jsonl             when each lead passed a milestone, and its transcript file (for token counts)
├── approvals/<run>              drop file containing a draft digest to approve externally
├── agents/<worker>.json         worker state: pane or agent:<id>, profile, current task
├── reviews/<id>/                /omh review output: brief.md, findings.md, homework.md, findings.json, state.json, stage*.json (kept; independent of runs)
└── runs/
    ├── <date>-<name>/
    │   ├── tab.json · status.json   this run's worker tabs and progress (removed on finish)
    │   ├── .launch.lock             held while /omh approve opens the run's worktree lead
    │   ├── lead.json                { pane, root } (plus opencode `session`) of the bound lead
    │   ├── finished.json · closed.json
    │   ├── draft.md                 plan draft before /omh approve
    │   ├── plan.md · plan.approved  approved plan and its digest
    │   ├── plan.v<n>.md             previous approved plans after a replan
    │   ├── plan.json · gates.json
    │   ├── usage.json               tokens by phase, lead / worker task and model
    │   └── <task>/brief.md · result.md · dispatch.json · verified.json | abandoned.json
    └── _scout/<scout>/          read-only scouts (same task files + collected.json)
```

- **`events.jsonl`:** Each line has `{ at, run, event, session, … }` with events `draft`, `approved`, `bound`, `unbound`, `wave_settled`, `alert`, `blocked_report`, `blocked_check`, `finished`, `closed`, and `approval_rejected`. An overtime reminder is an `alert` event with the `overtime` verdict. A `blocked_check` event holds `worker`, `task`, `check` (0 = first judgement), `result` (`held`, `raised`, `recovered`, or `error`), and the `probability`, or the `reason` when there is none (a failed request, `recheck-limit`, `check-disabled`; `recovered` has neither); it never holds screen text.
- **Quality history:** Every verified or abandoned task also appends one line (intent, profile, duration, outcome, and the lead's quality note) to `~/.local/state/oh-my-herdr/history.jsonl`.
- **Tokens:** `usage.json` is counted again from the agents' own session logs each time a gate passes and when the run is finished or closed (`core/usage.ts`, `scripts/omh-usage.py`, which only reads). `omh_status` shows it, and the gate and finish answers give one line.
  - *Workers:* a log is matched by the prompt omh sent, which names the brief, so re-dispatches, reused workers and a Claude worker's own subagents are all covered. Claude Code, senpi, pi and agy logs are read; opencode workers are not, and count as unknown.
  - *Lead:* only a Claude Code lead. Its tokens, its own subagents' included, go to the milestone they led up to (draft and approval: `planning`; gate n: `wave n`; finish: `finish`). This is an estimate: other talk in the same session is counted too, and the reply after `finish` is not.
  - *Not known is never 0:* `unknown` lists tasks, attempts or a lead that could not be counted. Agents delete old logs, so a count once made is kept. `/omh review` sessions are not counted.
- **PR reviews:** `.omh/reviews/<id>/` holds what `/omh review <PR link>` produced (`brief.md`, `findings.md`, `findings.json` including the reviewer's `lean` on each decision, `homework.md` when there is homework, `reply-previous.md` when a reply draft was set aside for a re-run, `state.json`, `stage1.json`, `stage2.json`, `recheck.json` and raw outputs). It is keyed by platform, repository, PR number and head commit, separate from `runs/`, and listed by `/omh review` (unread ones `[new]`). A finished review shows a one-line notice and adds its PR number to the host's unread-review state cell (`state.reviews`), drawn as `✉ #42` in the status surface; opening the discussion (`/omh review <number|id>`) records `openedAt` and clears it. The detached PR worktree lives under `worktree.directory` (`<directory>/<repo>/<id>`), beside the `in-<id>` (prompts, diff, `plans/` with copies of the newest approved plans, and `talk/` for the discussion) and `out-<id>` (reviewer JSON and the discussion's `reply.md`) folders, and is kept until the user removes it with `git worktree remove`. Reviews and the discussion are read-only, start in the main checkout, and never touch run state; the optional `.omh/review.md` project rules are read from the main checkout only. See [review.md](review.md).
