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
| `args` | CLI flags passed straight to the agent (model name, thinking level, permission mode, etc.). |
| `family` | Any label you choose (e.g. `claude`, `deepseek`, `gemini`). Reviewers are automatically routed to a different family than the implementer. |
| `model`, `subagent_type` | For subagent profiles only. Sets the model alias/ID and agent type (`general-purpose` by default in Claude Code). For `oc-subagent`, `kind` (`general`) and `model` come from the agent definition unless overridden here ([details](opencode.md#opt-in-opencode-child-sessions)). |
| `quota` | The quota provider name when it can't be inferred from `agent`/`args`. Set to `null` to skip quota checks for this profile ([details](quota.md)). |

### Built-in categories

The lead routes tasks using eight standard categories: `explore`, `librarian`, `quick`, `deep`, `visual-engineering`, `writing`, `oracle`, and `reviewer`.

A category value can be:
- A list of profile names (fallback order),
- A single profile name string, or
- An object `{ "profiles": [...], "preamble": "..." }` if you want to attach a custom role instruction file (defaults live in `skills/oh-my-herdr/assets/preambles/`).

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
- **Antigravity (`agy-*`):** `agy-gemini` (medium) and `agy-review` (high) run `agy` on Gemini 4 Neon (`family: "gemini"`) in herdr panes. When a Claude profile writes code, reviews naturally route to `agy-review` for a different model family. They report status on `herdr` only (skipped on `hc`), and read quota via `agy usage --json` ([quota.md](quota.md)).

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
- **Herdr app layout:** With `hc.panes: "tab"`, workers open in `omh` tabs inside the lead's space (`max_panes_per_tab` per tab). With `"none"`, they stay listed as sub-agents you can click to open. Outside the app, they're standard `hc` terminals (`hc ls`, `hc attach <address>`).
- **Notifications:** `hc.notify` is off by default because `oh-my-herdr` already handles waking the lead; `hc` also does not send desktop notifications.

---

## Worker tabs

In `herdr`, pane workers open in dedicated `omh-workers` tabs inside the lead's workspace (added after your existing tabs).

Each tab holds up to `max_panes_per_tab` panes (default `4`), arranged in an even grid (4 → 2×2, 6 → 3×2, 9 → 3×3). Once a tab is full, the next worker opens `omh-workers-2`, and so on. If you close workers with `/omh teardown`, new ones reuse those slots cleanly. *(For `hc`, see [Where workers run](#where-workers-run-herdr-or-herdr-core).)*

---

## Working with git worktrees

`oh-my-herdr` doesn't create or delete git worktrees for you — you stay in full control of git. To run a task in its own isolated branch and directory:

```sh
git worktree add ../repo.worktrees/x -b feat/x
cd ../repo.worktrees/x && claude
/omh approve <id>
```

Running `/omh approve [<id>]` binds your current session to that run in whichever checkout you're in. The run records `{ pane, root }` in `lead.json`, and `/omh runs` shows every active run with its lead and directory.

- Running two leads in the same checkout is allowed, though keeping their changes separate is up to you.
- `omh_status finish` and `/omh close [run] [force]` only update `.omh/` state (`close` requires `force` if a run isn't finished yet) — they never touch git or delete worktrees.

### Environment variables

| Variable | What it controls |
| --- | --- |
| `OMH_DIR` | Overrides the `.omh/` directory location. By default, `oh-my-herdr` resolves to your main checkout's `.omh/` via `git rev-parse --git-common-dir`, so worktrees automatically share run state. |
| `OMH_RUN` | Binds a freshly started lead to a specific run ID (using its current checkout as the root). Ignored if the session was already bound or if the run is closed (`closed.json`). |
| `OMH_ROLE` | Set to `worker` automatically on every spawned worker so the plugin stays dormant inside worker panes. |

---

## Customizing agents (advanced)

You can define custom CLI agents or override built-in ones under `"agents"`:

```jsonc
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
```

| `launch` mode | How the worker is started |
| --- | --- |
| `herdr-kind` | Uses `herdr agent start <name> --kind <kind> --pane <pane> -- <args>`. |
| `command` | Runs `<command> <args>` in a pane with `HERDR_AGENT=<detect_as>`. Great for forks or wrappers that `herdr` doesn't recognize natively. |
| `subagent` | Spawns a host subagent (`$.subagent.spawn` in Claude Code, or an opt-in child session in opencode via `oc-subagent`). |

### Additional agent fields

- **`host`:** For `"launch": "subagent"` agents — either `"claudecode"` (default) or `"opencode"` (used by `oc-subagent` in [agents.json](../skills/oh-my-herdr/assets/agents.json)). Profiles for the other host are automatically filtered out so one config works on both.
- **`reports`, `min_version`, `version_cmd`:** Declare which backends an agent can report status to, and the minimum required version:
  ```jsonc
  "senpi": {
    "launch": "command",
    "command": ["senpi"],
    "reports": ["herdr", "hc"],
    "min_version": { "hc": "2026.11.21" },
    "version_cmd": ["senpi", "--version"]
  }
  ```
  If an agent can't report on the active backend (or is too old), routing automatically skips its profiles and `/omh check` flags the mismatch.
- **`stall_seconds`:** How long (default `30`s) a worker has to start working after dispatch before being checked as stalled.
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
