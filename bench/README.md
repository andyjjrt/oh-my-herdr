# omh bench

An experiment that asks whether oh-my-herdr earns its cost. Not part of the plugin.

**Status: design draft.** The base project, graders and harness do not exist yet, and nothing has
been run.

## Questions

1. Does omh beat one strong agent whose work gets an independent review?
2. If so, does the gain come from splitting the work, or from mixing models?
3. What does a handoff lose, and what does it save?

## Arms

| Arm | What runs |
| --- | --- |
| B | One strong model in one session: plan, implement, check its own work |
| B+ | B, then one review by a model of another family, then the same session fixes the findings |
| C | omh, with every worker on the strong model |
| D | omh with its normal routing |

- B+ − B: the value of an independent review.
- **D − B+: the value of omh.** This is the main comparison.
- D − C: the value of mixing models. C − B+: the value of splitting the work. C runs only if D
  looks different from B+.

Held equal: the prompt, the start commit, the strong model (B's session and D's lead), the reviewer
model, effort level, permissions, tool versions and time limit. Nobody helps during a run: a
question is answered with "Use your own judgement.", and D's plan is approved unchanged.

## The base project

`hookpost`, a webhook delivery service: HTTP API, background worker, SQLite and a CLI. Bun and
TypeScript, no runtime dependencies, about 3,000 lines, with its own docs, conventions and tests.
It is an existing codebase on purpose, because understanding existing code is part of what a
handoff has to carry.

It is finished and frozen before the first scored run. Any later change starts a new bench version,
and results from different versions are never mixed.

## Tasks

| Task | Shape | What it tests |
| --- | --- | --- |
| [`filter`](tasks/filter/prompt.md) | small, one path | omh's fixed overhead; omh is expected to lose |
| [`surface`](tasks/surface/prompt.md) | three independent parts | splitting the work |
| [`lifecycle`](tasks/lifecycle/prompt.md) | one coupled state machine | the cost of putting split work back together |
| [`ordering`](tasks/ordering/prompt.md) | vague report, scattered clues | exploration and the plan handoff |

Each task has a `prompt.md`, which every arm gets word for word, and a `grading.md`, which no arm
may see.

## Grading

Hidden tests drive the service from outside: HTTP, CLI and a fake receiver. They never import the
project's code, so a different internal design cannot fail them. They run in a Linux container, in
which a skipped test counts as an error.

A run **passes** when every required check passes and the project's original tests still pass.

Before a task is used:

- the start commit fails its required checks;
- a reference solution passes them all;
- a second correct solution with a different design passes too;
- a broken variant for each required check fails that check;
- B passes roughly 40–80% of its trial runs. An easier or harder task is changed before any arm is
  compared, since it cannot show a difference.

Tasks and graders are then frozen. They are not changed after a result from D has been seen.

Secondary measures: share of checks passed, wall time, and defects found by a reviewer who sees only
the diff and not the arm.

## Cost

Every session of a run counts: lead, workers, scouts, reviewers, retries and fixes. For C and D, omh
already counts them in `.omh/runs/<run>/usage.json`; its `unknown` list must be empty. B and B+ need
the same count of their own sessions, from these logs:

| Source | Where | Care needed |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/**/*.jsonl` | one response spans several lines: count each `message.id` + `requestId` once |
| senpi | `~/.senpi/agent/sessions/**/*.jsonl` | `usage` also carries a cost |
| agy | `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl` | tokens are top-level fields of `PLANNER_RESPONSE`; one file may hold several tasks, so split at `USER_INPUT` |

Tokens of different providers are not added together. The ledger keeps input, cache read, cache write
and output per model, and converts them with one dated price list. Two totals are reported: list
price of everything, and Claude alone, since saving Claude quota is the likely benefit. Logs are
copied into the run's results as soon as it ends, because the tools may delete them. A run with a
missing log has no valid cost.

## Isolation

- Each run gets a fresh copy of the base project outside this repository, as a new git repository
  with one commit. Otherwise the agent could read `grading.md`, this repository's `CLAUDE.md` or an
  earlier run.
- `.omh/` belongs to that copy. The omh plugin is off in B and B+.
- User memory and user-level instructions are off, or identical in every arm.
- The order of arms is shuffled, so quota and time of day do not favour one.

## Limits

A run stops at its time limit, its cost limit, or a quota block. The first two count as a failure. A
quota block or a harness fault makes the run invalid: it is repeated, and both are reported.

## Steps

1. Build `hookpost`, the graders and the reference solutions; validate them as above.
2. Calibrate the tasks with B.
3. **Pilot:** `surface` and `lifecycle`, B+ and D, one run each (4 runs). This tests the harness and
   the ledger. It says nothing about which arm is better.
4. **Main:** 4 tasks × B+ and D × 3 runs (24 runs). Add B and C where they would explain a
   difference.
5. **Reality check:** one task replayed from a real, larger repository. If it contradicts the bench,
   trust it over the bench and look for what the bench gets wrong.

Results are reported per task, with every run shown. Three runs per cell can only reveal large
differences.

## Decision rule

Set before the main runs. omh is worth its cost if, over the 12 runs of each arm:

- D passes at most one run fewer than B+, **and** its median Claude cost is at least 30% lower; or
- D passes at least three runs more than B+, at no more than twice the total list price.

Otherwise the default advice becomes one agent plus an independent review, with omh only for the
task shapes where it won.

## Handoff experiments

Separate from the arms, because they vary one thing inside omh.

**Plan to new lead** (`/omh approve`), on `ordering`. One long planning session is recorded and
frozen, and every variant starts from that same point:

1. continue in the same session (`here`);
2. a new lead in a worktree, which sees only the plan;
3. the same, plus a short summary of the exploration.

If 3 beats 2, plans leave out something the lead needs. If 2 beats 1, dropping the old context helps.

**Lead to worker**, on one part of `lifecycle`, with the same worker model and plan:

1. one sentence;
2. the normal brief;
3. the brief plus the lead's findings.

Measured: first-pass success, tokens, files read again, and wrong assumptions in the result.

## Open decisions

- The strong model. Proposed: Opus 5.5 for B, B+ and D's lead.
- The reviewer, which has to be the same in B+ and D.
- Time and cost limits, to be set from the calibration runs.
