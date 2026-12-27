# Task graph

An optional live view of the run's tasks and their dependencies:

```text
W1  ╭───────────────────╮  ╭───────────────────╮
✓   │ T1 PR link parser │  │ T2 Path classes   │
    │ ✓ done            │  │ ✓ done            │
    ╰─────────┬─────────╯  ╰─────────┬─────────╯
              ╰───────────┬──────────╯
                          ▼
W2              ╭───────────────────╮
                │ T3 Review flow    │
                │ ● running · 12m   │
                ╰─────────┬─────────╯
              ╭───────────┴──────────╮
              ▼                      ▼
W3  ╭───────────────────╮  ╭───────────────────╮
    │ T4 Docs           │  │ T5 Review         │
    │ ○ idle            │  │ ○ idle            │
    ╰───────────────────╯  ╰───────────────────╯
```

It only reads `.omh/`. There are two views over one core (`graph/core/`), and neither has a build step
or a binary:

| You use | Install | Where it goes |
| --- | --- | --- |
| the [Herdr app](https://herdr.dev) (hc) | the mod in `graph/app/` | the computer that shows the Herdr window |
| [herdr](https://herdr.dev/tui) in a terminal | the herdr plugin | the machine herdr runs on |
| any other terminal, hc terminals included | nothing: run it from a checkout | the machine the project is on |

## Herdr app mod

A mod belongs to the window, so it is installed on the computer that runs the Herdr app, **not on the
machines it connects to**. Projects on those machines work with nothing installed there: the mod
reads their `.omh/` through Herdr's own connection, with `sh`, `git` and `awk`.

Copy the folder `graph/app/mods/omh-graph` to `~/.config/herdr-app/mods/`. On the computer with the
app, from a checkout there:

```sh
cp -R graph/app/mods/omh-graph ~/.config/herdr-app/mods/
```

or from a checkout on another machine:

```sh
scp -r <machine>:/path/to/oh-my-herdr/graph/app/mods/omh-graph ~/.config/herdr-app/mods/
```

Then run **omh: task graph** from the command palette. The graph opens in a pane to the right and
follows the shown space: it looks in the folder its terminals are in now, the last focused one first. To bind a key, add this to `~/.config/herdr-app/keys.json`:

```json
{ "global": { "ctrl-alt-g": { "command": "pane.split", "args": { "direction": "right", "mod": "omh-graph" } } } }
```

Click a task to select it; click it again, or press *Go to worker*, to go to its worker's terminal.
`‹` and `›` switch runs.

## herdr plugin

Needs herdr 0.8 or newer and [bun](https://bun.sh) on `PATH`, on macOS or Linux.

```sh
herdr plugin install andyjjrt/oh-my-herdr       # or, from a checkout: herdr plugin link /path/to/oh-my-herdr
herdr plugin action invoke oh-my-herdr.graph    # graph-down opens it below
```

To bind a key, in `~/.config/herdr/config.toml`:

```toml
[[keys.command]]
key = "prefix+g"
type = "plugin_action"
command = "oh-my-herdr.graph"
description = "omh task graph"
```

## Any terminal

From your project, on the machine it is on (needs bun):

```sh
bun /path/to/oh-my-herdr/graph/tui/main.ts                # live
bun /path/to/oh-my-herdr/graph/tui/main.ts print [run]    # print once
```

In an hc terminal this shows in the Herdr app like any other program, so it is also the way to have
everything on the remote machine.

| Key | Does |
| --- | --- |
| `↑` `↓` `←` `→` / `k` `j` `h` `l` | select a task; its state, and what it waits for or needs, show below |
| `n` / `p` | next / previous run |
| `enter` | go to the worker's herdr pane; for an hc worker, show its `hc attach` command |
| `q` | quit |

## Reading it

Each task is a box, each wave a row, and a line runs down from a task to the tasks that need it. A
dependency that another one already implies is not drawn. The selected task's lines stand out.

| State | Terminal | Task |
| --- | --- | --- |
| idle | `○` | not started |
| running | `●` | a worker is on it, and for how long |
| blocked | `?` | the worker is waiting on a prompt or question |
| alert | `!` | the worker stopped, stalled or is gone |
| reported | `◆` | reported by the worker, not verified yet |
| done | `✓` | verified by the lead |
| abandoned | `✗` | given up |

`✓` below a wave's number: its gate has passed. When all of a wave's tasks are closed and only the gate
is left, the header says what it is. The app uses a coloured dot and border instead of the icons.

The view starts on the open run led in this checkout, else the newest open one. Blocked and most alert
states come from the lead through `status.json`, so they are as fresh as the lead session; without
one, the view shows what the files say.
