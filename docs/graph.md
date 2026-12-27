# Task graph

An optional live view of the run's tasks and their dependencies:

```text
    ✓ Wave 1
✓     T1 PR link parser
│ ✓   T2 Path classification
├─╯
│   ▶ Wave 2 — gate: all tests pass
●     T3 Review flow · 12m
├─╮
│ │   Wave 3
│ ○   T4 Docs
○     T5 Independent review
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
| `↑` `↓` / `j` `k` | select a task; its state, and what it waits for or needs, show below |
| `←` `→` / `h` `l` | another run |
| `enter` | go to the worker's herdr pane; for an hc worker, show its `hc attach` command |
| `q` | quit |

## Reading it

A lane runs down from a task to the tasks that need it. A dependency that another one already implies
is not drawn. Only the current wave shows its gate.

| Icon | State | Task |
| --- | --- | --- |
| `○` | pending | not started |
| `●` | working | a worker is on it |
| `?` | blocked | the worker is waiting on a prompt or question |
| `!` | alert | the worker stopped, stalled or is gone |
| `◆` | reported | reported by the worker, not verified yet |
| `✓` | verified | verified by the lead |
| `✗` | abandoned | given up |

The app shows a coloured dot: hollow when there is nothing to check, green when verified. The other
states are also in words.

The view starts on the open run led in this checkout, else the newest open one. Blocked and most alert
states come from the lead through `status.json`, so they are as fresh as the lead session; without
one, the view shows what the files say.
