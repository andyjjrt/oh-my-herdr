# Status line

Whenever a run is active, `oh-my-herdr` displays a compact progress indicator — for example `omh ██░░░░ 2/5` (plus `⚠1` if a worker needs your attention).

You can choose where it appears with the `display` option (in `/plugin` → `oh-my-herdr` → configure for Claude Code, or in `opencode.json` for opencode):

- **`statusline`** *(default)* — Appended to the end of the hint line under the prompt (e.g. `⏵⏵ auto mode on · esc to interrupt · omh ██░░░░ 2/5`).
- **`panel`** — Drawn as its own row right above the prompt, including the current wave: `omh ██░░░░ 2/5 · W2/3 · ⚠1`.
- **`off`** — Hidden (useful if you integrate progress into your own custom status line below).

Want the full breakdown? Run `/omh board` anytime to open the live board with every wave, task, worker, and quota.

*(In opencode, the TUI reads `display` from `opencode.json` and opens the board and `plan.md` in a panel — see [opencode.md](opencode.md#options). Both hosts write the same `.omh/status.json` file described below.)*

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

If you run several leads at once (for example, in separate git worktrees), each checkout automatically shows its own run's progress:

- `.omh/status.json` holds the **summary** (the unbound session's run at top level, plus a `runs` list of all active runs).
- Each **bound** lead also writes its own `.omh/runs/<run>/status.json`.
- `claudecode/statusline/omh-wave` checks `runs/*/lead.json` for the newest open run whose `root` matches your current git directory, and falls back to the summary if none matches (or once a run finishes and its status file is removed).
- If two leads share the same checkout, both show the most recently bound run for that directory.
- To see *every* active run from any checkout, run `omh-wave --runs [dir]` (or `--field runs`, requires `jq`). It prints one line per run: `<id> <state> <done>/<total> <goal>`.
- `OMH_DIR` is respected everywhere.

---

## Helper CLI & JSON format

If you want to build your own status integration, here's the exact contract:

### `claudecode/statusline/omh-wave [dir]`
- Prints the formatted progress string (`██░░░░ 2/5`, plus `⚠1` when a task needs attention), or prints nothing when no run is active.
- Searches for the nearest `.omh/status.json` at or above `dir`.
- Flags: `--field <name>` prints a single field; `--json` prints the raw JSON; `--runs` lists all active runs.
- Always exits `0` (safe to call from status-line scripts).

### `.omh/status.json` fields

| Field | Description |
| --- | --- |
| `version` | Schema version (currently `1`). Future updates only add fields. |
| `run`, `goal` | Active run ID and goal text. |
| `stage` | `draft` (waiting for `/omh approve`, `line` is `✎ plan draft`), `approved` (waiting for waves, `line` is `✓ plan approved`), or `running`. Counts are `0` until `running`. |
| `wave`, `waves` | Current wave number and total wave count. |
| `done`, `total`, `alerts` | Whole-run counts. A task counts as `done` once its wave's gate has passed (so a run waiting on its final gate shows e.g. `4/5`, not `5/5`). |
| `wave_done`, `wave_total` | Current wave counts (`done` = reported or closed). |
| `line` | Ready-to-display progress string. |
| `updated_at` | Timestamp of the last update. |

The file is updated whenever run state changes and removed once every gate has passed.
