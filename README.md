# oh-my-herdr

**Turn one coding agent into a team.**

`oh-my-herdr` lets your main coding agent (**Claude Code** or **opencode**) act as a **tech lead**. Give it a big goal, and it explores the codebase, drafts a plan for your approval, and delegates the work to parallel worker agents running in [herdr](https://herdr.dev) panes or as subagents — automatically picking the right model for each task based on task type and remaining subscription quota.

Inspired by [OmO (oh-my-openagent)](https://omo.dev).

![oh-my-herdr run workflow](assets/diagrams/workflow.svg)

---

## How it works

1. **You give a goal:** Type `/ulw paginate the orders API and add tests`.
2. **The lead explores and plans:** It fans out quick read-only scouts to understand your codebase, writes a plain-English plan, and **pauses for your approval**.
3. **You approve:** Review the draft with `/omh plan`, then run `/omh approve`. By default the run moves into its own git worktree with a new lead there, so this session stays free for the next piece of work.
4. **Workers execute in waves:** The run's lead splits the plan into waves of non-overlapping tasks (so two workers never edit the same file) and dispatches them in parallel inside the run's worktree.
5. **Automatic wake-ups and checks:** You don't have to babysit terminals. The lead is woken automatically when a wave finishes or a worker gets stuck, verifies each result, and moves on to the next wave.

---

## Quick start

`oh-my-herdr` shares one core engine across two hosts: **Claude Code** and **opencode**.

### Option A: Claude Code (recommended)

**Prerequisites:** [herdr](https://herdr.dev), `python3`, and a logged-in Claude Code CLI.

1. **Install the plugin** inside Claude Code:
   ```text
   /plugin install oh-my-herdr --marketplace andyjjrt/oh-my-herdr
   ```
   Press `y` when asked `Add marketplace?`, then choose your install scope.

2. **Start Claude Code inside herdr:** Launch `herdr`, open a pane in your project directory, and run `claude`.
   > Using the [Herdr desktop app](https://github.com/herdrdev/herdr-app) / [herdr-core](https://github.com/herdrdev/herdr-core)? Just run `claude` in a Herdr app pane — workers will automatically launch as `hc` terminals ([details](docs/configuration.md#where-workers-run-herdr-or-herdr-core)).

3. **Verify your setup:**
   ```text
   /omh check
   ```
   This shows your active config, which worker agents are available, and your remaining quota for each subscription. Fix anything it flags.

4. **Start your first run:**
   ```text
   /ulw paginate the orders API and add tests
   ```
   When the lead finishes drafting `.omh/runs/<run>/draft.md`, preview it with `/omh plan` and kick off execution with `/omh approve`. By default that opens the run in its own git worktree (`~/.herdr/worktrees/<repo>/<run>`, branch `omh/<run>`) with a new lead there; add `here` (`/omh approve here`) to run it in this session instead.

   > **First approval:** Claude Code asks once per repo whether you trust it. If you have used Claude Code in the repo's main checkout, its worktrees are covered; if not, run `claude` there once and accept "Yes, I trust this folder".

> **Tip:** Add `.omh/` to your project's `.gitignore`. That's where `oh-my-herdr` stores plans, briefs, and worker results for each run.

### Option B: opencode (2.4.2+)

The opencode plugin lives in `opencode/` (packaged as `oh-my-herdr-opencode`, not yet published on npm).

1. Install dependencies once from your local checkout:
   ```sh
   cd /path/to/oh-my-herdr/opencode && bun install
   ```
2. Add the plugin to your project's `opencode.json`:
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
3. Start `opencode` inside a herdr pane in your project, then run `/omh check` and `/ulw <goal>`.

The session that runs `/ulw` becomes the lead, and workers still run in herdr panes. See [docs/opencode.md](docs/opencode.md) for full setup details and TUI features.

### Optional: Offload routine work to cheaper models

By default, workers use Claude Code (plus built-in subagents). If you want to route routine or heavy coding tasks to cheaper models on OpenCode Go, install [senpi](https://github.com/code-yeongyu/senpi) and log in:

```sh
bun add -g @code-yeongyu/senpi   # or: npm install -g --ignore-scripts @code-yeongyu/senpi
senpi                            # then run /login → OpenCode Go
```

---

## Commands

| Command | What it does |
| --- | --- |
| `/ulw <goal>` | Start a new run: explore → draft plan → approve → parallel waves → verify |
| `/omh check` | Check your active config, installed worker agents, and subscription quotas |
| `/omh status` | Show a quick summary of the current run (`/omh status full` lists every task and worker) |
| `/omh plan` | Toggle a side-by-side preview of the current plan next to the lead |
| `/omh approve [run] [here] [force]` | Approve the draft and hand the run to a new lead in its own git worktree (`here` approves in this session; `force` takes over a run and implies `here`) |
| `/omh review [<PR link> \| <number>] [again]` | Review a GitHub or Azure DevOps PR of this repo in the background: a one-line notice and `✉ #42` status mark lead to a one-page brief of decisions for you and copyable homework for the author; `/omh review <number>` (or a full review id) opens a separate read-only discussion and drafts your reply (bare `/omh review` lists saved reviews; `again` re-runs) |
| `/omh runs` | List every run with its state, lead, and checkout |
| `/omh close [run] [force]` | Close a run, tear down its workers, and print its worktree path and branch (`force` closes an unfinished run) |
| `/omh clean [run]` | Remove a closed run's worktree: closes its lead and deletes the worktree and its merged branch (bare `/omh clean` lists what is left) |
| `/omh board` | Toggle the full status board pane (waves, tasks, workers, and quotas) |
| `/omh quota` | Check current usage across all configured subscriptions |
| `/omh teardown` | Close all worker panes |

You don't even have to memorize `/ulw` — saying things like *"ulw"*, *"split this across several agents"*, or *"use herdr to parallelize this"* triggers the same workflow.

All commands work in both Claude Code and opencode. In opencode's TUI, read-only `/omh` commands answer instantly without waiting for a model turn ([details](docs/opencode.md#the-tui)).

---

## Why use oh-my-herdr?

- **Plan first, code second:** The lead writes a readable plan and waits for your sign-off before touching code. Tasks are grouped into waves with strict file ownership so parallel workers never step on each other's toes.
- **Isolated worktrees:** Each approved run gets its own git worktree and lead, so the approving session is free to plan the next run while the previous one works.
- **Mix panes and subagents seamlessly:** Fast, lightweight tasks (like codebase exploration) can run immediately in host subagents, while longer coding tasks or other model providers run in visible herdr panes. Both are tracked and diagnosed the same way.
- **Smart, quota-aware routing:** Every task is categorized (`explore`, `quick`, `deep`, `reviewer`, etc.). `oh-my-herdr` picks the first configured profile whose provider still has quota left — and automatically picks a *different* model family to review another model's code.
- **Zero idle polling:** After dispatching a wave, the lead ends its turn instead of burning tokens waiting. When a wave finishes — or if a worker hits a snag (`quota-exhausted`, `permission-prompt`, `config-error`, `crashed`, `interrupted`) or runs past its time limit (`overtime`) — `oh-my-herdr` wakes the lead with a clear diagnosis.
- **Live progress at a glance:** See a compact progress bar right in your status line (or a panel above the prompt), or open `/omh board` for the full picture.
- **Task graph:** An optional view, in the Herdr app or a terminal, draws the run's tasks and their dependencies live — see [docs/graph.md](docs/graph.md).
- **Built-in quality history:** Every verified task logs a one-line quality note, profile, and duration to `~/.local/state/oh-my-herdr/history.jsonl` so you can see which models perform best for which jobs.

---

## Documentation

| Guide | What you'll find |
| --- | --- |
| [Configuration](docs/configuration.md) | Profiles, task categories, panes vs. subagents, worker tabs, `herdr` vs. `hc`, and plugin options |
| [opencode](docs/opencode.md) | Using `oh-my-herdr` with opencode, TUI behavior, and opt-in child sessions (`oc-subagent`) |
| [PR review](docs/review.md) | `/omh review`: decisions needing your judgement, author homework, the read-only discussion and reply draft, `.omh/review.md` project rules, access and safety |
| [Quota](docs/quota.md) | How subscription quotas are checked and how to add your own provider script |
| [Status line](docs/status-line.md) | Customizing progress display and integrating with your own Claude Code status line |
| [Architecture](docs/architecture.md) | How the shared core, host adapters, worker state machine, guards, and `.omh/` files work |
| [The `.omh/` contract](docs/external-contract.md) | What outside tools may read from and write to `.omh/`: events, run files, approval drop files, `OMH_RUN` |
| [Setup reference](skills/oh-my-herdr/references/setup.md) | Detailed `herdr` and `senpi` setup instructions (also read by the lead) |
| [The lead's workflow](skills/oh-my-herdr/SKILL.md) | The skill prompt the lead follows, plus role brief templates in [roles.md](skills/oh-my-herdr/references/roles.md) |
| [Changelog](CHANGELOG.md) | Release history and changes |

> **Bundled skills:** This repo includes unmodified copies of the `herdr` skill from [herdrdev/herdr](https://github.com/herdrdev/herdr/tree/master/skills/herdr) ([NOTICE](skills/herdr/NOTICE.md)) and the `herdr-core` skill from [herdrdev/herdr-core](https://github.com/herdrdev/herdr-core/tree/master/skills/herdr-core) ([NOTICE](skills/herdr-core/NOTICE.md)), both Apache-2.0. If you installed either separately, remove the duplicate so it doesn't load twice.

---

## Troubleshooting

| Problem | Likely cause & fix |
| --- | --- |
| **No `omh_*` tools in Claude Code** | The plugin only activates when Claude Code is running inside a herdr pane (`HERDR_ENV=1`) or an `hc` terminal. Start `herdr` first, then run `claude` inside a pane. |
| **No `omh_*` tools in opencode** | Make sure the plugin is listed under `plugins` in `opencode.json` (requires opencode 2.4.2+), and that `OMH_ROLE=worker` is not set in your shell. |
| **A Claude worker is stuck on "Do you trust this project?"** | Claude hasn't trusted that folder yet. Switch to that worker's pane and accept the prompt once. |
| **A new run's lead is stuck on "Do you trust this folder?"** | Claude hasn't trusted this repo yet. Accept once in that pane, or run `claude` in the repo's main checkout beforehand and accept "Yes, I trust this folder"; that covers all its worktrees. |
| **`config-error` diagnosis** | Usually a typo in a model ID, a missing login, or an unset API key. Re-dispatching won't fix it — update your config and verify with `/omh check`. |
| **`quota-exhausted` or `no-profile`** | A subscription hit its quota limit. The lead will try another profile; if everything is exhausted, run `/omh quota` to see when each provider resets. |
| **A subagent worker is `blocked` (Claude Code)** | It's waiting on a permission prompt inside the lead's own session. Approve or deny it there. |
| **False `blocked` alerts** | A worker is reported `blocked` while it is still working. The opt-in `blocked_check` asks Jev (TypeSafe) whether the screen really needs a person; likely false alarms stay silent and are re-checked every 30 s. See [Blocked check](docs/configuration.md#blocked-check-blocked_check). |
| **Two workers edited the same file** | File ownership (`owns`) in the plan overlapped. Run `/omh teardown` and ask the lead to re-plan with disjoint ownership. |

---

## Development

```sh
bun scripts/sync.ts --check                                # verify claudecode/core and claudecode/skills are in sync
bun test core/ opencode/                                   # run core and opencode adapter tests
claude --plugin-dir ~/codes/github/oh-my-herdr/claudecode  # load locally (or add to CLAUDE_CODE_PLUGIN_DIRS)
claude plugin validate claudecode
claude plugin test claudecode
```

---

## License

MIT — see [LICENSE](LICENSE).

`skills/herdr/` and `skills/herdr-core/` are bundled from their respective projects under the Apache-2.0 license (see [skills/herdr/LICENSE](skills/herdr/LICENSE) and [skills/herdr-core/LICENSE](skills/herdr-core/LICENSE)).
