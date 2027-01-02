# Using oh-my-herdr with opencode

`oh-my-herdr` also runs as an [opencode](https://opencode.ai) V2 plugin. Your opencode session acts as the lead, while workers run in the same `herdr` panes as Claude Code — plus optional opencode child sessions if you turn them on.

Both hosts share the exact same `core/` engine, `skills/oh-my-herdr/` workflow, `.omh/` files, and `omh_*` tools. You can even switch between Claude Code and opencode mid-run.

---

## Setup

**Requirements:**
- **opencode 2.4.2 or newer** (built against `@opencode/plugin` 2.4.2; auto-continue uses the `experimental.idle` hook added in 2.4).
- **[herdr](https://herdr.dev)** with your worker agents installed and integrated (e.g. `herdr integration install claude`).

**Steps:**

1. Install the plugin's dependencies once from your local checkout:
   ```sh
   cd /path/to/oh-my-herdr/opencode && bun install
   ```
2. Register the plugin in your project's `opencode.json` (the package `oh-my-herdr-opencode` isn't on npm yet, so point `package` to your local checkout):
   ```json
   {
     "plugins": [
       {
         "package": "/path/to/oh-my-herdr/opencode",
         "options": { "display": "statusline" }
       }
     ]
   }
   ```
3. Start `opencode` inside a `herdr` pane in your project directory.
4. Run `/omh check` to verify your setup and quotas, then start a run:
   ```text
   /ulw paginate the orders API and add tests
   ```

**Good to know:**
- Any opencode pane started as a worker (`OMH_ROLE=worker`) stays dormant and loads no `oh-my-herdr` tools.
- The built-in config includes an `opencode` pane worker profile, though no category uses it by default — add `"opencode"` to a category if you want opencode pane workers. (It reports status on `herdr` only, so it's skipped on the `hc` backend.)
- Unlike Claude Code, opencode doesn't require `herdr` just to boot — you can draft a run and use the read-only `/omh` commands headlessly. `/omh approve` opens a worktree lead on the resolved backend; when no backend can be used (or this is not a git repo) it approves in this session and says why, and dispatching pane workers still requires a pane backend.

---

## Options

Configure plugin options in the `options` object of your `opencode.json` plugin entry (normalized by `optionsOf` in `core/runtime.ts`):

| Option | Default | What it does |
| --- | --- | --- |
| `display` | `statusline` | Where the TUI draws progress: `statusline`, `panel` (a row above the composer), or `off`. |
| `backend` | `auto` | Where new pane workers start: `auto` (`herdr` when inside herdr, else `hc`), `herdr`, or `hc`. |
| `wakeOnSettle` | `true` | Automatically wake the lead when a wave settles or a worker needs attention. |
| `notifyHuman` | `true` | Also send a `herdr` notification when attention is needed. |
| `autoContinue` | `false` | Prompt the lead to keep going if the run isn't finished and no workers are busy. |
| `autoContinueMax` | `3` | Max consecutive auto-continues (any message you type resets the count). |
| `verbose` | `false` | *Claude Code only.* opencode renders its own tool rows, so this option has no effect here. |

> Note: A non-`auto` `backend` in `.omh/config.json` (or `~/.config/oh-my-herdr/config.json`) overrides `options.backend`. All other options are read only from `opencode.json`.

---

## Key differences from Claude Code

| | Claude Code | opencode |
| --- | --- | --- |
| **Lead identity** | The session inside the herdr pane | The session that runs `/ulw` or an `omh_*` tool |
| **Tool names** | `mcp__oh-my-herdr__omh_*` | `omh_*` |
| **Wake-ups** | Prompt submitted by the mod | Queued synthetic message (`session.synthetic`) |
| **`/omh` output** | Printed immediately | Instant in the TUI for read-only commands; queued into the session otherwise |
| **Tool rows** | Compact rows (`verbose` expands) | opencode's native rows (results capped at 12,000 chars) |
| **Built-in subagents** | Claude Code `Agent` tool | `subagent` tool (blocked unless a category routes to an `oc-subagent` profile) |
| **Auto-continue hook** | `turn.complete` | `experimental.idle` |

---

### The TUI

In opencode's TUI, `oh-my-herdr` integrates right alongside your conversation:
- **Progress bar:** Shown in the status line (or above the composer with `display: "panel"`), showing the run's progress when bound or the worktree-run overview when unbound, staying quiet when there is nothing to show. Finished PR reviews you have not opened append `✉ #42` (or the count, e.g. `✉ 4`, for more than three) until you open the review's discussion; with no run or overview it shows `omh ✉ #42` alone.
- **Panels & toasts:** Opens the full board and `plan.md` in a side panel, and pops up toasts when a worker blocks or a wave settles.
- **Instant read-only commands:** `/omh status`, `quota`, `check`, `runs`, `plan`, and `board` answer immediately over plugin RPC without triggering a model turn; bare `/omh review` shows the whole saved-review list in a dialog.
- **State-changing commands:** `approve`, `review`, `close`, `clean`, and `teardown` run through the server command. A worktree handoff from `approve` answers immediately and reports its progress and result as queued synthetic messages with `resume: false`, so the outer session is not resumed; an in-place approval (`here`, or when approve falls back to this session) wakes this session so it can split the plan into waves. `/omh review <PR link>` starts a background review, `again` re-runs one, and `/omh review <number|id>` opens the read-only discussion in its own terminal tab; the TUI shows the first line as a toast. Every `/omh review` message uses `resume: false` — a finished review sends only one omh-authored notice line (no PR text, no model turn). `close`, `clean` and `teardown` also use `resume: false`.

---

### Opt-in opencode child sessions

If you'd like fast tasks to run in an opencode child session instead of opening a `herdr` pane, you can opt in by defining a profile with `"agent": "oc-subagent"` and adding it to a category:

```jsonc
{
  "profiles": {
    "oc-subagent-deep": { "agent": "oc-subagent", "family": "deepseek" }
  },
  "categories": {
    "quick": ["oc-subagent-deep", "go-fast"]
  }
}
```

You can also force it for a single task by passing `"profile": "oc-subagent-deep"` to `omh_dispatch`.

- **Default definition:** In `skills/oh-my-herdr/assets/agents.json`, `oc-subagent` defaults to `{ "launch": "subagent", "host": "opencode", "kind": "general", "model": "opencode-go/deepseek-v4.1-flash" }`. Override `subagent_type` or `model` on the profile if you want a different agent or model.
- **How it runs:** The child session is created with a fixed agent/model and no `parentID` (so opencode doesn't double-notify on top of `oh-my-herdr`'s wake-up). Progress is tracked via `session.execution.*` events, and on completion its final assistant message is saved as `result.md`. Failed or interrupted children settle as `gone`; if the event stream drops early, the plugin checks `session.get` for the real outcome.
- **Host isolation:** Subagent definitions declare `"host": "claudecode"` (default) or `"opencode"`. Each host automatically filters out the other's subagent profiles so a single config works cleanly on both.

---

## Switching between Claude Code and opencode

Because both hosts read and write the exact same `.omh/` files, you can hand off an active run between them inside the same `herdr` pane:

1. Start a run in **Claude Code** and dispatch a wave of pane workers.
2. Quit `claude`, then start `opencode` in the **same pane** (keeping the same `HERDR_PANE_ID`).
3. Run `/omh approve <id> here` — because `lead.json` already names this pane, it takes over as this session's run without `force`, adopts the live workers, and routes the next wave settlement straight to opencode. (Plain `/omh approve <id>` would open a new worktree lead instead.)
4. You can switch back to Claude Code the exact same way — no host-specific state is required.

You can also run a Claude Code lead in one worktree and an opencode lead in another against the same `.omh/` directory; each keeps its own run, workers, wakes, and scouts.

---

## Under the hood

### Lead claiming and wake-ups
Every `/ulw` or `omh_*` tool call claims that session as the lead (and `/omh` claims it if no session has claimed it yet). Claiming is separate from being bound to a run: `/omh approve` hands the run to a new worktree lead by default, and `/omh approve here` binds this session. Active runs record the opencode `session` alongside `pane` and `root` in `runs/<run>/lead.json`.

Wake-ups are delivered as queued synthetic user messages (`session.synthetic`, `delivery: "queue"`), each with a fresh `msg_` ID so repeated identical alerts aren't deduplicated away. Failed submits are re-queued for the next flush, and the lead session is restored from `lead.json` on restart so waiting waves aren't stranded.

### Guards
Once a session has claimed the lead:
- **File ownership:** While bound to a run, `edit` and `write` are blocked on files owned by running tasks; `patch` is guarded via `permission.evaluate`. Worker and child sessions are not the lead, so they aren't blocked.
- **Subagent guard:** Even before a run is bound, the built-in `subagent` tool is restricted to `oc-subagent` profiles configured in your categories (mapping opencode's `general` to `general-purpose`). With the default config, it's denied and points the lead to `omh_dispatch` scouts instead.

### Auto-continue and compaction
- **Auto-continue (`experimental.idle`):** Fires when the lead goes idle with open tasks/gates, `autoContinue` is enabled, the count is below `autoContinueMax`, no worker or background job is active, and the last turn wasn't a question tool. Typing any user message resets the counter; synthetic prompts do not.
- **Compaction:** After context compaction, `oh-my-herdr` appends the live run board with `resume: false` so the lead keeps accurate wave/worker state without starting a new turn.

### Process isolation (avoid shared services)
Run each lead as its own `opencode` process inside its `herdr` pane — **do not** attach a lead TUI to a shared `opencode serve --service`. A shared service inherits the environment of whichever pane started it first (if that was a worker pane with `OMH_ROLE=worker`, the plugin stays dormant for every project; if it was another lead pane, every session gets the wrong `HERDR_PANE_ID`).

Because opencode's `ctx.storage` is shared across projects, `oh-my-herdr` keys every state cell by `sha256(omh + "\0" + root + "\0" + pane)` (or without `pane` outside herdr/hc), isolating bound runs, workers, wakes, continue counters, and quota caches across panes and worktrees.

---

## Known limits

- **One lead per opencode server process:** Runtime state is process-wide, so run one `opencode` process per lead pane/worktree rather than a shared service. Within a server, the latest session to call an `omh_*` tool (or bind a run with `/omh approve here`) becomes the lead.
- **Restarts keep the previous lead until you act:** On boot, the lead session is restored from `lead.json` so queued wakes aren't lost. If you open a brand-new session in the TUI, run `/ulw`, `/omh approve here`, or an `omh_*` tool (or continue the previous session) to claim lead.
- **No pane detection outside herdr:** Without `HERDR_PANE_ID`, `lead.json` stores `pane: null`. Wake-ups still work via the session ID, but pane-based conflict checks can't detect another live opencode lead.
- **File guard activates once claimed and bound:** Edits aren't guarded until the session claims the lead and binds to a run (the `subagent` guard activates as soon as the lead is claimed).
- **Plugin options live in `opencode.json` only:** Aside from `backend`, options aren't read from `.omh/config.json`.
- **No compact tool rows:** opencode displays full `omh_*` tool inputs/outputs; results are capped at 12,000 characters with a truncation marker.
- **Headless `/omh` is asynchronous:** Outside the TUI (e.g. `opencode run`), `/omh` replies via a queued synthetic message instead of answering immediately.
- **Child sessions don't survive server restarts:** Completion is watched in-process via event subscriptions. Any `result.md` already written is safe, but an in-flight child answer can be lost on restart.
- **Blocked child sessions:** Because completion uses `session.execution.*` events rather than a live status stream, a child stuck on a permission prompt may fail before reporting as `blocked`.

---

## See also

- [Configuration](configuration.md) — profiles, categories, agents, and config search order
- [Quota](quota.md) — quota-aware routing and custom provider scripts
- [Architecture](architecture.md) — the shared core and host adapters
- [README](../README.md) — quick start and development commands
