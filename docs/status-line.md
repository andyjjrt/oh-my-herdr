# Status line

Whenever a run is active, `oh-my-herdr` displays a compact progress indicator — for example `omh ██░░░░ 2/5` (plus `⚠  1` if a worker needs your attention).

When this session is not bound to a run (for example the session that ran `/omh approve` and handed the run to a worktree lead), it shows an overview of the worktree runs instead: `omh 2 running · 1 done · ⚠  1 · ✎ draft`. See [Unbound sessions: the overview](#unbound-sessions-the-overview).

You can choose where it appears with the `display` option (in `/plugin` → `oh-my-herdr` → configure for Claude Code, or in `opencode.json` for opencode):

- **`statusline`** *(default)* — Appended to the end of the hint line under the prompt (e.g. `⏵⏵ auto mode on · esc to interrupt · omh ██░░░░ 2/5`).
- **`panel`** — Drawn as its own row right above the prompt, including the current wave: `omh ██░░░░ 2/5 · W2/3 · ⚠  1`.
- **`off`** — Hidden (useful if you integrate progress into your own custom status line below).

Want the full breakdown? Run `/omh board` anytime to open the live board with every wave, task, worker, and quota.

*(In opencode, the TUI reads `display` from `opencode.json` and opens the board and `plan.md` in a panel — see [opencode.md](opencode.md#options). Both hosts write the same `.omh/status.json` file described below.)*

---

## Unbound sessions: the overview

A session that is not bound to a run shows the worktree-run overview in the same place (status line, panel, or opencode status slot):

```text
omh 2 running · 1 done · ⚠  1 · ✎ draft
```

| Part | Counts |
| --- | --- |
| `N running` | Approved runs not finished or closed whose lead runs in a linked git worktree of this repository, including runs approved but not yet split into waves. |
| `N done` | Finished runs (`finished.json`, or every gate passed) not closed whose linked worktree still exists on disk. |
| `⚠  N` | Runs needing you: a run with an alert in its status, or a running run whose lead pane is gone. Such a run is also counted in `running`. |
| `✎ draft` | This session's own open draft (a `draft.md` in its current run), not older drafts left behind. |

- Zero parts are left out; when everything is zero and there is no draft, nothing is shown.
- Runs led in the main checkout, and old runs without a worktree, never count in the overview.
- If this session is working its own run in the main checkout without a binding (a current run with a `plan.json`), it keeps showing that run's single-run progress instead.
- A bound session shows only its own run's progress, as before.
- Between `/omh approve` and the new lead binding, the overview may briefly show nothing or only the draft.
- The unbound session refreshes the overview from the existing ~7 s approval poll — no new watcher or timer.

---

## Adding progress to your own Claude Code status line

![A custom status line ending in the run's progress](../assets/statusline.png)

Regardless of your `display` setting, `oh-my-herdr` always keeps `.omh/status.json` up to date so you can wire it into a [custom Claude Code status line](https://code.claude.com/docs/en/statusline).

The fastest way to set this up is to paste the prompt below straight into Claude Code (and then set `display` to `off` if you don't want it shown twice):

> Add the oh-my-herdr run progress to my status line. Find where the oh-my-herdr plugin is
> installed and call its `claudecode/statusline/omh-wave` with the status line input's
> `workspace.project_dir` as the argument; it prints a short progress line, or nothing when no run
> is open. Append that output to my current status line after the folder and branch, separated by
> ` · `. If I have no status line yet, make one: model with context %, folder, git branch, and that
> progress. Set `"refreshInterval": 5` on `statusLine` in `~/.claude/settings.json`.

> **Why `refreshInterval` matters:** Without it, Claude Code only refreshes your status line after each assistant reply — so you wouldn't see workers finishing while the lead is idle.

---

## Multiple runs and git worktrees

Each checkout shows what concerns it:

- `.omh/status.json` holds the **summary**: the unbound session's own run at top level (if any), an `overview` of worktree runs, and a `runs` list of all active runs.
- Each **bound** lead also writes its own `.omh/runs/<run>/status.json`.
- `claudecode/statusline/omh-wave` checks `runs/*/lead.json` for the newest open run whose `root` matches your current git directory; from a linked worktree that prints the run's progress.
- If none matches (the main checkout with no run led there), `omh-wave` falls back to the summary: the overview when worktree runs exist, otherwise the single-run progress of a local run. When a run is led in the main checkout, that run's progress is shown as before.
- If two leads share the same checkout, both show the most recently bound run for that directory.
- To see *every* active run from any checkout, run `omh-wave --runs [dir]` (or `--field runs`, requires `jq`). It prints one line per active run: `<id> <state> <done>/<total> <goal>`.
- `OMH_DIR` is respected everywhere.

---

## Helper CLI & JSON format

If you want to build your own status integration, here's the exact contract:

### `claudecode/statusline/omh-wave [dir]`
- Prints the formatted progress string (`██░░░░ 2/5`, plus `⚠  1` when a task needs attention), the overview from the main checkout when no run is led there (`omh 2 running · 1 done · ⚠  1 · ✎ draft`), or prints nothing when there is nothing to show.
- In a linked worktree it prints the progress of the run bound to that checkout; from the main checkout it prints that run's progress if a run is led there, otherwise the overview.
- Searches for the nearest `.omh/status.json` at or above `dir`.
- Flags: `--field <name>` prints a single field; `--json` prints the raw JSON; `--runs` lists all active runs.
- Always exits `0` (safe to call from status-line scripts).

### `.omh/status.json` fields

`runs/<run>/status.json` (written by the run's bound lead) holds the run fields below. The top-level `.omh/status.json` summary holds the same fields for the unbound session's own run (if any), plus `overview` and `runs`. Existing fields keep their names, types, and meaning; new fields are only added.

| Field | Description |
| --- | --- |
| `version` | Schema version (currently `1`). Future updates only add fields. |
| `run`, `goal` | Run ID and goal text of the session's own run (in an unbound summary, its open draft if it has one; otherwise empty). |
| `stage` | Where the run is: `draft` (waiting for `/omh approve`), `approved` (waiting for waves), or `running`. In a run's own status file, `line` is `✎ plan draft` or `✓ plan approved` while waiting; counts are `0` until `running`. |
| `wave`, `waves` | Current wave number and total wave count. |
| `done`, `total`, `alerts` | Whole-run counts. A task counts as `done` once its wave's gate has passed (so a run waiting on its final gate shows e.g. `4/5`, not `5/5`). `alerts` counts tasks needing the user. |
| `wave_done`, `wave_total` | Current wave counts (`done` = reported or closed). |
| `line` | Ready-to-display progress string. In an unbound summary with an overview it is the overview text (e.g. `omh 2 running · 1 done · ⚠  1 · ✎ draft`); when the session is itself working a local `plan.json`, it is that run's progress. |
| `updated_at` | Timestamp of the last update. |
| `tasks` | Every task of the run: `[{ id, status, note }]`, where `status` is `pending`, `working`, `blocked`, `alert`, `reported`, `verified` or `abandoned`. Absent until `stage` is `running`. |
| `overview` | Summary only: `{ running, done, alerts, draft }` behind the overview line (`draft` is a boolean). |
| `runs` | Summary only: one row per active run: `id`, `goal`, `done`, `total`, `state` (`draft`, `approved`, or `running`), `alerts` (tasks needing attention), and `lead_live` (`true` or `false`, or `null` when unknown or there is no lead pane). |

The files are updated whenever run state changes, and only written when something other than `updated_at` changed. A run's own `runs/<run>/status.json` is removed once it is finished; the summary is removed when there is nothing left to show.
