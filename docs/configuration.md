# Configuration

`oh-my-herdr` works out of the box with a sensible default setup, so you don't need to configure anything just to try it. When you want to customize which models handle which tasks, tune concurrency, or switch worker backends, this guide covers everything available.

---

## Where config is loaded from

`oh-my-herdr` uses the **first** config file it finds (files are not merged — whichever one wins is used in full):

1. `$OMH_CONFIG` (if set)
2. `<project>/.omh/config.json` (project-specific)
3. `~/.config/oh-my-herdr/config.json` (your personal default)
4. The built-in [config.default.json](../skills/oh-my-herdr/assets/config.default.json)

> **Tip:** The easiest way to customize is to copy [config.default.json](../skills/oh-my-herdr/assets/config.default.json) into `~/.config/oh-my-herdr/config.json` and tweak it from there. Run `/omh check` anytime to see which file is active and catch any mistakes.

---

## Profiles and categories

Routing is built on two simple ideas:

- A **profile** defines *who* does the work (one specific agent + model + flags).
- A **category** defines *what kind of work* it is, and lists profiles in order of preference.

When the lead dispatches a task, `oh-my-herdr` walks down the category's list and picks the first profile whose provider still has [quota](quota.md) remaining. For code reviews, it also automatically skips the model family that wrote the code so you get an independent second opinion.

```jsonc
{
  "max_concurrent": 5,        // max active workers at once (panes + subagents combined)
  "max_panes_per_tab": 4,     // panes per worker tab (see Worker tabs below)
  "max_task_minutes": 0,      // wake the lead when a task runs longer; 0 = off (see Task time limit below)
  "profiles": {
    "claude-sonnet": {
      "agent": "claude",
      "family": "claude",
      "args": ["--model", "sonnet", "--permission-mode", "auto"]
    },
    "go-deepseek": {
      "agent": "senpi",
      "family": "deepseek",
      "args": ["--provider", "opencode-go", "--model", "deepseek-v4.1-flash", "--thinking", "max"]
    },
    "sub-explore": {
      "agent": "subagent",
      "family": "claude",
      "subagent_type": "Explore",
      "model": "haiku"
    }
  },
  "categories": {
    "explore":  ["sub-explore", "go-deepseek"],
    "deep":     ["go-deepseek", "claude-sonnet"],
    "security": { "profiles": ["claude-sonnet"], "preamble": "preambles/security.md" }
  }
}
```

### Profile fields

| Field | What it does |
| --- | --- |
| `agent` | How the worker is launched. Built-in options: `claude`, `pi`, `senpi`, `opencode`, `agy`, `subagent`, or `oc-subagent` (defined in [agents.json](../skills/oh-my-herdr/assets/agents.json)), or any custom entry you add under `agents`. |
| `args` | CLI flags passed to the agent (model name, thinking level, permission mode, etc.). `{cwd}`, `{root}` and `{omh_dir}` expand at spawn ([details](#placeholders-in-args)). |
| `family` | Any label you choose (e.g. `claude`, `deepseek`, `gemini`). Reviewers are automatically routed to a different family than the implementer. |
| `model`, `subagent_type` | For subagent profiles only. Sets the model alias/ID and agent type (`general-purpose` by default in Claude Code). For `oc-subagent`, `kind` (`general`) and `model` come from the agent definition unless overridden here ([details](opencode.md#opt-in-opencode-child-sessions)). |
| `quota` | The quota provider name when it can't be inferred from `agent`/`args`. Set to `null` to skip quota checks for this profile ([details](quota.md)). |

### Built-in categories

The lead routes tasks using eight standard categories: `explore`, `librarian`, `quick`, `deep`, `visual-engineering`, `writing`, `oracle`, and `reviewer`.

A category value can be:
- A list of profile names (fallback order),
- A single profile name string, or
- An object `{ "profiles": [...], "preamble": "...", "max_task_minutes": N }` for a custom role instruction file and/or a per-category time limit (defaults live in `skills/oh-my-herdr/assets/preambles/`).

---

## Task time limit (`max_task_minutes`)

A worker can stay busy past the point where it is useful. Set a time limit, in minutes, to have the lead check on it. `0` (the default) turns the limit off:

```json
{
  "max_task_minutes": 45
}
```

A category can override the global value in its object form. `0` turns it off for that category:

```json
{
  "categories": {
    "deep": { "profiles": ["go-deepseek", "claude-sonnet"], "max_task_minutes": 90 },
    "quick": ["go-deepseek"]
  }
}
```

The limit is fixed when the task is dispatched, so a later config change does not move a task already in flight. It counts wall-clock time from dispatch.

At the limit the lead is woken with an `overtime` alert. The worker keeps running and its phase does not change. The reminder repeats every limit while the task stays `dispatched` or `running`.

When the lead gets the alert:
1. Read the worker's screen.
2. If the work is fine, call `omh_status` with `action: "extend"` and the task. `minutes` is optional; without it the next check is one more limit away.
3. If it is stuck, re-dispatch the task or `abandon` it.
4. If the phase looks wrong (it finished or is working again), call `recheck` with the task.

Scouts and subagent workers are covered too. A `blocked` worker is not reminded while it waits (it already has a blocked alert), but the clock keeps counting; when it reports working again, an overdue check fires almost at once. The same goes for `stalled`, `checking` (done without a result yet) and `idle-no-result`: no reminder while in them, and the clock resumes from where it stood if the worker goes back to work. A worker that finishes, disappears or is re-dispatched drops its check.

---

## Blocked check (`blocked_check`)

`blocked` alerts can be false alarms: the screen reading can match text while the agent is still working. This opt-in check asks Jev (TypeSafe's decision model) whether the bottom of a pane worker's screen really needs a person before the lead is woken. It is off by default; with the block absent or `enabled` false, alerts behave as before.

```json
{
  "blocked_check": {
    "enabled": false,
    "url": "https://api.typesafe.ai/v1/systemone",
    "model": "jev-latest",
    "false_alarm_below": 0.1
  }
}
```

| Field | Default | What it does |
| --- | --- | --- |
| `enabled` | `false` | Turns the check on. |
| `url` | `https://api.typesafe.ai/v1/systemone` | Where the request is sent. Must be `https`, or `http` on `localhost`, `127.0.0.1` or `[::1]`; embedded credentials are rejected. |
| `model` | `"jev-latest"` | Model name sent in the request. |
| `false_alarm_below` | `0.1` | Probability threshold (0–1). Only a probability strictly below this value is held as a likely false alarm. |

The API key is read only from the `TYPESAFE_API_KEY` environment variable of the lead's process, never from config, logs, or error messages. Set it before starting the lead, and restart the lead after setting or changing it.

When a pane worker enters `blocked`:

- A probability strictly below `false_alarm_below` is a likely false alarm: nothing is raised, and the worker is looked at again every 30 s while it stays `blocked`.
- If it is still `blocked` after the third re-check (about 90 s), the lead is woken regardless of the answer.
- A probability at or above the threshold (a yes or an unsure answer), any error, or no answer within 2 s wakes the lead at once.

The 2 s timeout and the 30 s / three-recheck schedule are fixed in code, not configurable. Turning the check off while a worker is held wakes the lead at its next re-check, at most 30 s later.

**Cost of a wrong answer:** the default threshold is a starting value and has not been calibrated; no accuracy is claimed. A real block misjudged as a false alarm is reported about 90 s late, plus the time the calls take.

> **Privacy warning:** when enabled, the check sends the worker's agent name and the last 40 non-empty lines of its terminal screen to the configured `url` (Jev at TypeSafe by default). The screen text is sent unredacted and may contain code, output, or secrets. The `blocked_check` event records only the judgement fields, never the screen text.

A project's `.omh/config.json` can set `blocked_check.url`, so a repository decides where its workers' screens and your `TYPESAFE_API_KEY` are sent. Check that file in repositories you did not write.

`url` can point to any service speaking the same request format: a `POST` of JSON `{ model, state: { agent, screen }, questions: { needs_attention: { type: "noul", instructions } } }`, expecting `{ "answers": { "needs_attention": { "noul": <probability 0..1> } } }`. It must use `https`, or `http` on localhost. Without a key no `Authorization` header is sent; with the default URL and no key, no request is sent and the lead is woken as before.

Only pane workers' `blocked` alerts are checked. Subagent workers, `stalled`, `idle-no-result`, `gone`, and `overtime` alerts, and a report that starts with `STATUS: BLOCKED`, always wake the lead as before. When enabled, `/omh check` reports a bad `url`, a `false_alarm_below` outside 0–1, and a missing `TYPESAFE_API_KEY` when the URL is the default.

To tune it, inspect `blocked_check` records in `.omh/events.jsonl` (`worker`, `task`, `check`, `probability` or `reason`, and `result`), and try sample screens with `bun scripts/jev-blocked-eval.ts` from a source checkout.

---

## Pane workers vs. subagent workers

Depending on the chosen profile's `agent`, a task either opens in a **herdr pane** or runs as a **subagent** inside the lead's host:

![Worker dispatch target: herdr/hc pane vs host subagent](../assets/diagrams/worker-types.svg)

| | Pane worker | Subagent worker |
| --- | --- | --- |
| **Startup time** | ~10–30 seconds | Instant |
| **Available models** | Any CLI agent & provider | Claude models in Claude Code; any opencode model via `oc-subagent` |
| **Quota & permissions** | Its own session & provider | Claude Code: shares the lead's. opencode: uses the profile's model/provider |
| **Visibility** | Switch to its pane and watch live | Transcript / final report only |
| **Reused across tasks?** | Yes (stays warm for the same profile) | No (one task per subagent) |
| **Outlives the lead?** | Yes | No |

**Rule of thumb:** Use subagents for fast, lightweight, or read-only tasks (`explore`, `quick`, read-only reviews), and keep heavier implementation work or third-party providers in pane workers.

- `Explore` and `Plan` subagents are read-only, which works seamlessly — `oh-my-herdr` saves their final reply as `result.md`.
- In Claude Code, if a subagent hits a permission prompt, it asks inside the lead's session.
- In opencode, child-session subagents (`oc-subagent`) are opt-in ([see opencode.md](opencode.md#opt-in-opencode-child-sessions)).

### Default routing table

The built-in config blends subagents (`◆`) and pane workers like this (first usable profile wins):

| Category | Fallback order |
| --- | --- |
| `explore` | `◆ sub-explore` → `go-fast` → `agy-gemini` → `go-deepseek` |
| `quick` | `◆ sub-haiku` → `go-fast` → `agy-gemini` → `go-deepseek` |
| `librarian` | `◆ sub-haiku` → `go-fast` → `agy-gemini` → `go-deepseek` |
| `oracle` | `claude-review` → `◆ sub-review` → `agy-review` → `go-deepseek` |
| `reviewer` | `claude-review` → `agy-review` → `◆ sub-review` → `go-deepseek` |
| `deep` | `go-deepseek` → `agy-gemini` → `claude-sonnet` → `◆ sub-sonnet` |
| `visual-engineering` | `claude-sonnet` → `agy-gemini` → `◆ sub-sonnet` → `go-deepseek` |
| `writing` | `go-deepseek` → `agy-gemini` → `◆ sub-sonnet` → `claude-sonnet` |

A few built-in notes:
- **In opencode:** Claude Code subagent profiles are automatically hidden, so categories fall through to their pane profiles.
- **opencode as a worker:** The default config includes an `opencode` pane profile (launched with `OMH_ROLE=worker`), though no category uses it by default. Add `"opencode"` to any category to enable it. (Reports status on `herdr` only, so it's skipped on the `hc` backend.)
- **Antigravity (`agy-*`):** `agy-gemini` (medium) and `agy-review` (high) run `agy` on Gemini 4 Neon (`family: "gemini"`) in worker panes. When a Claude profile writes code, reviews naturally route to `agy-review` for a different model family. They report status on both `herdr` and `hc` (agy emits OSC 7501), and read quota via `agy usage --json` ([quota.md](quota.md)).

### The lead's own subagents

Sometimes the lead calls its host's built-in subagent tool directly (for example, Claude Code's `Agent` tool for quick `Explore` calls while planning). `oh-my-herdr` keeps those calls aligned with your config:

| If your categories include… | What happens when the lead calls the built-in subagent tool |
| --- | --- |
| **No subagent profiles** (pane workers only) | Blocked — the lead is told to dispatch read-only scouts via `omh_dispatch` instead. |
| **Some subagent profiles** | Allowed only for those `subagent_type`s and models (unspecified or unlisted models fall back to the first allowed model for that type). |

With the built-in config in Claude Code, the lead can launch `Explore` (haiku), `general-purpose` (haiku/sonnet), and `Plan` (opus). In opencode, the same rule guards the built-in `subagent` tool using `oc-subagent` profiles — since none are enabled by default, it's blocked until you route a category to one ([opencode.md](opencode.md#opt-in-opencode-child-sessions)).

---

## Where workers run: herdr or herdr-core

Pane workers can run in classic **herdr** panes or in **herdr-core** (`hc`) terminals (the engine behind the [Herdr desktop app](https://github.com/herdrdev/herdr-app)).

You can pick your default in the **Worker backend** plugin option (`/plugin` → `oh-my-herdr` → configure in Claude Code, or `opencode.json` in opencode). Setting a non-`auto` `backend` in `config.json` overrides it for that config:

```jsonc
{
  "backend": "auto",            // "auto" | "herdr" | "hc"
  "hc": {
    "panes": "tab",             // inside the Herdr app: "tab" or "none"
    "grid": true,               // arrange 3 or more workers in a tab as a grid (false: two a tab)
    "notify": false             // whether hc types worker notes into the lead pane
  }
}
```

| `backend` | Where new pane workers start |
| --- | --- |
| `auto` *(default)* | `herdr` panes if the lead is inside herdr; otherwise `hc` terminals |
| `herdr` | Always `herdr` panes (refused if the lead isn't running inside herdr) |
| `hc` | Always `hc` terminals, wherever the lead runs |

In Claude Code, the plugin activates whenever the lead runs in herdr (`HERDR_ENV=1`) or in an `hc` terminal (`HC_TERMINAL_ID`, such as a Herdr app pane or `hc run claude`). Changing `backend` mid-run is safe — existing workers stay on the backend they started on.

### Good to know when using `hc`

- **Status reporting:** `hc` relies on agents reporting status via OSC 7501 rather than screen scraping. Claude Code and `pi` support this; agents that don't report status are skipped by routing on `hc`.
- **Environment & secrets:** Workers inherit the lead's `PATH` and `OMH_ROLE=worker`, but **not** API keys or tokens (because `hc` exposes terminal argv to anyone listing terminals). Make sure secrets are available to the `hc` server environment, or restart it from your shell with `hc server restart --fresh`.
- **Persistence:** Workers start with `--outlive-parent` and automatically reattach if you restart the lead.
- **Herdr app layout:** With `hc.panes: "tab"`, workers open in `omh` tabs inside the lead's space as an even grid of up to `max_panes_per_tab` (4 → 2×2). See [the grid](#the-worker-grid-in-the-herdr-app). They start without a parent terminal, so the app's next / previous agent reaches each one (with `hc.notify: true` they keep it, since the notes need it). With `"none"`, they stay listed as sub-agents you can click to open. Outside the app, they're standard `hc` terminals (`hc ls`, `hc attach <address>`).
- **Notifications:** `hc.notify` is off by default because `oh-my-herdr` already handles waking the lead; `hc` also does not send desktop notifications.

---

### The worker grid in the Herdr app

The app always puts a new terminal to the right of a tab's last pane, at half its width, so four workers would come out 1/2, 1/4, 1/8 and 1/8 wide. With `hc.grid` on (the default), `oh-my-herdr` waits for the app to show a tab's third or later worker, then rewrites that tab as a grid in the app's layout document (`herdr-app`) on the machine running `hc`.

- That document also holds your other spaces and tabs, and its format belongs to the app. Only `omh` worker tabs are changed, and a write is refused if anything changed since it was read.
- A worker tab you have changed yourself (a dragged divider, a split, a pane of your own) is left alone, and the next worker opens in a new tab. The same happens if the app is closed or an update changes the format.
- Set `"hc": { "grid": false }` to turn it off: each tab then takes two workers side by side, with no edits to the document. `max_panes_per_tab: 1` gives each worker its own tab.

---

## Worker tabs

In `herdr`, pane workers open in dedicated `omh-workers` tabs inside the lead's workspace (added after your existing tabs).

Each tab holds up to `max_panes_per_tab` panes (default `4`), arranged in an even grid (4 → 2×2, 6 → 3×2, 9 → 3×3). Once a tab is full, the next worker opens `omh-workers-2`, and so on. If you close workers with `/omh teardown`, new ones reuse those slots cleanly. *(For `hc`, see [Where workers run](#where-workers-run-herdr-or-herdr-core).)*

---

## Working with git worktrees

By default, `/omh approve` gives a run its own git worktree and a new lead inside it, so the session that approved stays free to plan the next run.

What `/omh approve [run]` does:

1. Creates a linked worktree at `<worktree.directory>/<repo>/<run>` (by default `~/.herdr/worktrees/<repo>/<run>`) on branch `omh/<run>`, started from the current `HEAD` of your checkout. An existing worktree for that run at that path on that branch is reused; an existing branch without a worktree is attached; a conflicting path or a branch checked out elsewhere stops with an error and leaves git alone.
2. Starts a new lead there with `OMH_RUN=<run>` (on the `hc` backend inside the Herdr app, or a `herdr` workspace grouped under the repo), without stealing focus.
3. Has that lead approve the run and work it. The approving session is not bound to the run and can draft the next piece of work right away. In the Herdr app and herdr, the worktree is grouped under its repository.

Choose how approve behaves:

| Situation | Result |
| --- | --- |
| Unbound session, git repo, usable backend | Opens a worktree and a new lead; this session stays free |
| Already bound to this run | Approves in place and keeps leading it |
| `/omh approve [run] here` | Binds this session instead (the old behaviour, working in this checkout) |
| `/omh approve [run] force` | Takes the run over in this session (`force` implies `here`) |
| `worktree.on_approve: false` | `here` is the default |
| Not a git repo, or no usable backend (e.g. `backend: "herdr"` outside herdr) | Approves in this session and says why |
| Another live lead owns the run | With a pending draft: drops the approval for that lead and starts nothing. Without a draft: refuses and names the lead (unless `force`) |

A session already bound to a run can still approve a different run: the new run goes to its own worktree lead and this session keeps its binding. Binding this session to another run (`here` / `force`) is refused until its current run is finished or closed.

**Before the handoff** (answered right away):

- A finished run is refused: close it or draft a new run.
- The run needs a `draft.md`, or an already approved `plan.md` (an edited `plan.md` is re-approved). If the lead is running and has a pending revised draft, `/omh approve <run>` from outside drops the approval for that lead instead of starting anything.
- Uncommitted changes in tracked files stop the handoff, because the new worktree starts from `HEAD` and would not see them. The reply lists the files; commit them, or use `/omh approve <run> here`. Untracked files only produce a note. Ignored files (`node_modules`, `.env`, …) are not carried over either.
- A per-run launch lock (`runs/<run>/.launch.lock`) makes a second approve during a launch answer `already opening a worktree lead` instead of opening a second one. It is released when the launch ends (a lock older than 45 minutes counts as stale).

**In the background** (the command answers `opening worktree for <run>...` and reports progress and the outcome):

- Runs `worktree.setup` if set, in the new worktree.
- Starts the lead program (`worktree.lead_command`, else `claude` for Claude Code or `opencode` for opencode), checks Claude folder trust first when the lead is `claude`, and waits for the new lead to write `lead.json`. If the lead stops at a prompt (trust or login dialog), it is left open and you are asked once to answer it there; it keeps waiting up to 10 minutes.
- Drops the approval file (`.omh/approvals/<run>`) for the new lead, which approves the run and starts working. The draft digest must still match; if the draft changed meanwhile, nothing is approved.
- If the lead dies or times out, the terminal it started is closed and the worktree is kept so you can retry with `/omh approve <run>`. Setup or startup failures also keep the worktree and say how to retry.

**The new lead only sees the plan**, not the conversation that drafted it. Keep drafts self-contained (findings with `file:line`, constraints, decisions, acceptance checks).

### `worktree` config

```json
{
  "worktree": {
    "on_approve": true,
    "directory": "~/.herdr/worktrees",
    "setup": null,
    "lead_command": null
  }
}
```

| Field | Default | What it does |
| --- | --- | --- |
| `on_approve` | `true` | `true`: `/omh approve` opens a worktree and a new lead. `false`: approve in the current session (same as `here`). |
| `directory` | `"~/.herdr/worktrees"` | Where worktrees go, as `<directory>/<repo>/<run>`. Must be absolute (`/…`), `~`, or `~/…`; anything else falls back to the default and `/omh check` reports it. `~` expands to your home directory. |
| `setup` | `null` | Optional shell command (`sh -c`) run in the worktree before each lead launch, e.g. `bun install`. A failure stops the launch and keeps the worktree. Ignored files are not copied, so this is where to recreate `node_modules` or `.env`. |
| `lead_command` | `null` | Optional non-empty array of strings: the program and its arguments for the new lead (e.g. `["claude", "--permission-mode", "auto"]`). `null` uses the host's default: `claude` on Claude Code, `opencode` on opencode. Permission mode and CLI flags are not inherited from the approving session. |

A bad value falls back to its default and is shown by `/omh check`.

**Removing worktrees.** `oh-my-herdr` never merges, resets, or prunes anything, and deletes only when you run `/omh clean <run>`. `/omh close [run] [force]` tears down the run's workers and, when the run's lead is in a linked worktree, prints its path and branch (`worktree kept at <path> (branch omh/<run>) — not merged or removed.`). Once the branch is merged, run `/omh clean <run>` from another checkout: it closes the run's lead and deletes the worktree (ignored files such as `node_modules` and `.env` included) and the branch. It changes nothing and says why when the run is not closed, there are uncommitted or untracked files, the branch has commits that are not in the branch you have checked out (a squash merge counts as such), the lead is working or waiting, or another terminal is open in the worktree. There is no `force`: for those, use `git worktree remove <path>` and `git branch -D`. It never touches a checkout you made yourself. Bare `/omh clean` lists closed runs that still have a worktree. `omh_status finish` only records `finished.json`.

**Working in a checkout you made yourself.** Create the checkout as usual (`git worktree add ../repo.worktrees/x -b feat/x`), start `claude` or `opencode` there, and run `/omh approve <id> here` so this session leads the run in that checkout. Running two leads in the same checkout is allowed; keeping their changes separate is up to you.

### Environment variables

| Variable | What it controls |
| --- | --- |
| `OMH_DIR` | Overrides the `.omh/` directory location. By default, `oh-my-herdr` resolves to your main checkout's `.omh/` via `git rev-parse --git-common-dir`, so worktrees automatically share run state. |
| `OMH_RUN` | Binds a freshly started lead to a specific run ID (using its current checkout as the root); `/omh approve` starts the new worktree lead with it. Ignored if the session was already bound or if the run is closed (`closed.json`). |
| `OMH_ROLE` | Set to `worker` automatically on every spawned worker so the plugin stays dormant inside worker panes. |

---

## Worker trust and `.omh` access in worktrees

A worker or new lead in a fresh worktree can hit two separate obstacles. Both come from the worktree living outside the main checkout.

**1. Folder trust.** The first time an agent opens a folder it hasn't seen, it may ask you to trust it. Worktrees opened by `/omh approve` live at `~/.herdr/worktrees/<repo>/<run>` (or under `worktree.directory`), outside the repo, so every new worktree is a new folder.

**2. `.omh/` is outside the workspace.** `oh-my-herdr` always resolves `.omh/` through `git rev-parse --git-common-dir`, which points at the main checkout. That holds from a herdr worktree too:

```
~/.herdr/worktrees/lumewarp/x  →  ~/codes/github/lumewarp/.omh
```

The worker starts in the worktree, so the central `.omh/` is outside its workspace and behind a hidden path. `agy` asks before writing there, even in `--mode auto`.

### Per-agent behaviour

| Agent | Trust dialog | What `oh-my-herdr` does |
| --- | --- | --- |
| `agy` | Yes, and a trusted parent does **not** cover subfolders. | Adds a session-only `--settings` that trusts the exact cwd and allows writes to the central `.omh`. |
| `claude` | Once per repo: a worktree **is** covered by its repo's main checkout. | Reads `~/.claude.json` before spawning and fails fast with the trust hint. Never writes that file. |
| `opencode`, `pi`, `senpi` | No dialog. | Nothing needed. |

**agy.** The built-in `agy` entry passes `--settings` with `trustedWorkspaces: ["{cwd}"]` and `permissions.allow: ["write_file({omh_dir})"]`, so a new worktree starts with no trust dialog and no write prompt for `.omh/`. The flag is session-only and never saved to `~/.gemini/antigravity-cli/settings.json`. Override or clear it under `agents.agy` (shown below).

**claude.** Claude Code keeps trust per git repo: once you have accepted the dialog in the main checkout, none of its worktrees ask, wherever they live. Trusting a parent folder does not cover the repos inside it (checked with Claude Code 2.1.352). If you have never opened the repo in Claude Code, run `claude` in the main checkout once, answer "Yes, I trust this folder", then exit. Before starting a claude worker, `oh-my-herdr` reads `~/.claude.json` (read-only) and fails fast with this hint if neither the cwd, an ancestor nor the repo's main checkout is trusted; if the file is missing or unreadable, or the cwd is not an absolute path, the check is skipped. `/omh approve` runs the same check on the worktree before starting a claude lead and stops with that hint (keeping the worktree) if trust is missing. It reads `$CLAUDE_CONFIG_DIR/.claude.json` when that is set (as claude does), and compares the resolved (symlink-free) path. It never writes `~/.claude.json`, which would race running Claude Code sessions. If the check is ever wrong for your setup, turn it off with `"agents": {"claude": {"trust": null}}` in `config.json`.

**opencode, pi, senpi.** No trust dialog in a fresh folder, so nothing to configure.

### Placeholders in `args`

Agent `args` (`agents.<name>.args`), `review_args` and profile `args` accept these placeholders:

| Placeholder | Expands to |
| --- | --- |
| `{cwd}` | The worker's start directory (for example, the worktree). |
| `{root}` | The lead's checkout. |
| `{omh_dir}` | The absolute central `.omh` directory. |
| `{pr_worktree}` | *Reviews only.* The detached PR worktree the reviewer reads. |
| `{review_in}` | *Reviews only.* The `in-<id>` folder beside the worktree (prompts and diff, read access). |
| `{review_out}` | *Reviews only.* The `out-<id>` folder beside the worktree; the only folder a reviewer may write to. |

When an argument holds a JSON value (`{...}`, `[...]` or `--flag={...}`), placeholder values are JSON-escaped, so a path containing `"` or `\` cannot break it. A bare `{omh_dir}` or a plain path gets the value as is. Agent-level `args` are prepended before the profile's `args`; for `/omh review` (see [review.md](review.md)) the agent's `review_args` replace its `args` and come after the profile's `args`. The review placeholders are set only for `/omh review`.

The built-in `agy` entry uses this to cover every worktree without a per-repo edit:

```json
{
  "agents": {
    "agy": {
      "args": [
        "--settings",
        "{\"trustedWorkspaces\":[\"{cwd}\"],\"permissions\":{\"allow\":[\"write_file({omh_dir})\"]}}"
      ]
    }
  }
}
```

Add this to your `config.json` to override the built-in value. Set `"args": []` to clear it:

```json
{ "agents": { "agy": { "args": [] } } }
```

A profile that passes its own `--settings` probably replaces the built-in one (the last flag wins, untested). Merge the keys into one object, and clear the agent-level args in the same config: otherwise they are prepended too and agy receives two `--settings` flags.

```json
{
  "agents": { "agy": { "args": [] } },
  "profiles": {
    "agy-gemini": {
      "agent": "agy",
      "family": "gemini",
      "args": [
        "--model", "gemini-4-neon-medium", "--mode", "auto",
        "--settings", "{\"trustedWorkspaces\":[\"{cwd}\"],\"permissions\":{\"allow\":[\"write_file({omh_dir})\"]}}"
      ]
    }
  }
}
```

### Running agy yourself

If you launch `agy` outside `oh-my-herdr`, pick one of these.

**Template A: add the `.omh` directory for the session.** A profile override passes `--add-dir`:

```json
{
  "profiles": {
    "agy-gemini": {
      "agent": "agy",
      "family": "gemini",
      "args": ["--model", "gemini-4-neon-medium", "--mode", "auto", "--add-dir", "{omh_dir}"]
    }
  }
}
```

**Template B: allow it once per repo in agy's settings.** Add an absolute rule to `~/.gemini/antigravity-cli/settings.json`:

```json
{
  "permissions": {
    "allow": ["write_file(/absolute/path/to/main-checkout/.omh)"]
  }
}
```

A rule covers the directory recursively, and a write rule also allows reading. Run this from any worktree of the repo (a herdr worktree included). It finds the main checkout itself, backs up the file, and merges the rule:

```sh
MAIN=$(git rev-parse --path-format=absolute --git-common-dir | xargs dirname)
SETTINGS=~/.gemini/antigravity-cli/settings.json
mkdir -p "$(dirname "$SETTINGS")"
[ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
cp "$SETTINGS" "$SETTINGS.bak"
jq --arg rule "write_file($MAIN/.omh)" \
  '.permissions.allow = ((.permissions.allow // []) + [$rule] | unique)' \
  "$SETTINGS" > "$SETTINGS.tmp" && mv "$SETTINGS.tmp" "$SETTINGS"
```

To add a folder to `trustedWorkspaces` (for example, when you launch `agy` in a worktree yourself), run this from that folder. It adds the exact folder; agy does not extend trust to subfolders:

```sh
jq --arg ws "$PWD" '.trustedWorkspaces = ((.trustedWorkspaces // []) + [$ws] | unique)' \
  ~/.gemini/antigravity-cli/settings.json > /tmp/agy-settings.json &&
  mv /tmp/agy-settings.json ~/.gemini/antigravity-cli/settings.json
```

`~/.gemini/settings.json` belongs to the legacy Gemini CLI. agy reads `~/.gemini/antigravity-cli/settings.json`, so edits to the old file do nothing.

### Warnings

- **Globs are undocumented.** Rules like `*/.omh/*` or `**/.omh/**` may be accepted and then silently never match. Use absolute paths.
- **Avoid `--dangerously-skip-permissions`.** It removes the prompts and the safety net at once.
- **`--mode auto` needs agy's terminal sandbox.** If the sandbox is unavailable (some WSL or container setups), agy silently runs in default mode and asks for every write. Check the status bar to confirm auto mode is really on.

### Not verified yet

These parts follow agy's documentation and a live check of the trust dialog, but were not exercised end to end:

- Whether `--add-dir` works on a dot-directory such as `.omh`.
- How `--settings` merges when both the agent and the profile pass one.
- Whether the `write_file` rule takes effect during a model turn.

Check once in a real worktree. If a prompt still appears, use Template B.

### Sources

- [agy permissions](https://antigravity.google/docs/permissions.md)
- [agy CLI reference](https://antigravity.google/docs/cli/reference.md)
- [agy modes](https://antigravity.google/docs/cli/modes)
- [settings.json schema](https://antigravity.google/schemas/v1/settings.json)

---

## Customizing agents (advanced)

You can define custom CLI agents or override built-in ones under `"agents"`:

```jsonc
{
  "agents": {
    "claude":   { "launch": "herdr-kind", "kind": "claude" },
    "senpi":    {
      "launch": "command",
      "command": ["senpi"],
      "detect_as": "pi",
      "stall_seconds": 45,
      "diagnose": { "config-error": ["Model is unavailable"] }
    },
    "subagent": { "launch": "subagent" }
  }
}
```

| `launch` mode | How the worker is started |
| --- | --- |
| `herdr-kind` | Uses `herdr agent start <name> --kind <kind> --pane <pane> -- <args>`. |
| `command` | Runs `<command> <args>` in a pane with `HERDR_AGENT=<detect_as>`. Great for forks or wrappers that `herdr` doesn't recognize natively. |
| `subagent` | Spawns a host subagent (`$.subagent.spawn` in Claude Code, or an opt-in child session in opencode via `oc-subagent`). |

### Additional agent fields

- **`host`:** For `"launch": "subagent"` agents — either `"claudecode"` (default) or `"opencode"` (used by `oc-subagent` in [agents.json](../skills/oh-my-herdr/assets/agents.json)). Profiles for the other host are automatically filtered out so one config works on both.
- **`args`:** Extra launch arguments for every profile of this agent, prepended before the profile's `args`. `{cwd}`, `{root}` and `{omh_dir}` expand at spawn ([details](#placeholders-in-args)).
- **`review_args`:** The read-only launch for `/omh review` ([review.md](review.md)). They **replace** the agent's `args` for a review (those may open `.omh/` for workers) and come after the profile's own `args`, so they win; flags in the profile's `args` that would widen a reviewer's access (`--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions`, `--settings`, `--add-dir`, `--mcp-config`, `--plugin-dir`, `--plugin-url`, `--agents`, `--allowedTools`, `--permission-prompt-tool`, `--permission`, `--extension`) are dropped with their values first, so a model setup must not depend on them. Deny reads and writes in `{root}`: reviewers start there. They accept the `args` placeholders plus `{pr_worktree}`, `{review_in}` and `{review_out}` ([details](#placeholders-in-args)). An agent without `review_args` is never used for a review: routing skips its profiles and says why. The built-in entries that ship with `review_args` are `claude`, `senpi` and `agy`; `pi`, `opencode` and the subagent agents have none (add `review_args` under `agents.<name>` in `config.json` to make another agent usable). The reviewer's model and profile come from the `reviewer` category, and subagent profiles are never used for reviews.
- **`trust`:** A preflight before a pane worker starts. `"claude-json"` reads `~/.claude.json` (read-only) for a trusted cwd, parent or main checkout and fails fast with how to trust one; the built-in `claude` entry uses it.
- **`reports`, `min_version`, `version_cmd`:** Declare which backends an agent can report status to, and the minimum required version:
  ```jsonc
  {
    "senpi": {
      "launch": "command",
      "command": ["senpi"],
      "reports": ["herdr", "hc"],
      "min_version": { "hc": "2026.11.21" },
      "version_cmd": ["senpi", "--version"]
    }
  }
  ```
  If an agent can't report on the active backend (or is too old), routing automatically skips its profiles and `/omh check` flags the mismatch.
- **`stall_seconds`:** How long (default `30`s) a worker has to start working after dispatch before being checked as stalled.
- **`background`, `background_seconds`:** Regexes matched against the last 3 screen lines that mean "back at its prompt, but its own background commands still run". Such a worker isn't reported as `idle-no-result` until `background_seconds` (default `600`) have passed. The built-in `agy` entry matches its `N task(s)` footer; set `"background": []` to turn it off.
- **`diagnose`:** Extra regex patterns per diagnosis verdict to supplement the built-in screen checks.

---

## Plugin options

Configure these in `/plugin` → `oh-my-herdr` → configure (Claude Code), or inside the plugin's `options` object in `opencode.json` ([opencode.md](opencode.md#options)):

| Option | Default | What it does |
| --- | --- | --- |
| `display` | `statusline` | Where run progress appears: `statusline`, `panel`, or `off` ([status-line.md](status-line.md)). |
| `backend` | `auto` | Where new pane workers start: `auto`, `herdr`, or `hc` ([details](#where-workers-run-herdr-or-herdr-core)). |
| `wakeOnSettle` | `on` | Automatically wake the lead when a wave settles or a worker needs attention. |
| `notifyHuman` | `on` | Also send you a `herdr` notification when attention is needed. |
| `autoContinue` | `off` | Prompt the lead to keep going if the run isn't finished and no workers are currently busy. |
| `autoContinueMax` | `3` | Maximum consecutive auto-continues (any message you type resets the counter). |
| `verbose` | `off` | *(Claude Code only)* Show full `omh_*` tool calls and results instead of one-line summaries (`ctrl+o` still expands). |

> **Tip (Markdown previews in Claude Code):** If you have [prismantis](https://github.com/NahumLitvin/prismantis) installed, `/omh plan` renders `plan.md` in color and expanded worker reports display formatted markdown tables. Without it, `/omh plan` still works in plain text.
