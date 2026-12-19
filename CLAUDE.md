# oh-my-herdr

OmO-style multi-agent orchestration on herdr / herdr-core. A lead (Claude Code or opencode) plans,
fans tasks out to worker agents in herdr panes or hc terminals, and verifies the results.
Everything durable is a plain file under `.omh/`. See `docs/architecture.md` for the full picture.

## Scope: omh only does the basics

This repo is the orchestration core and nothing else: leads, workers, routing, quota, waves and
gates, plus the `.omh/` contract that outside tools may use (`docs/external-contract.md`: `events.jsonl`,
`runs/<run>/draft.md` and its `draftDigest`, `approvals/<run>` drop files, `OMH_RUN`). Related
projects live in sibling repos under `../` and stay independent:

| The change is about | Do it in |
| --- | --- |
| the document store: storage, REST, MCP, auth, events, `spool-client` | `../spool` |
| something weftline's core or plugin protocol does not offer (hooks, triggers, tool binding, …) | `../weftline` |
| the weftline ↔ omh integration: the spool directory protocol (`PROTOCOL.md`), `omh-bridge`, the scribe / trigger weftline plugins | `../omh-bridge` |
| orchestration itself, or the generic `.omh/` contract | here |

- **Decide where a change belongs before you edit.** Implement it in that repo, not here, and don't
  add a workaround in omh for something another project should provide. When a request mixes
  concerns, do the omh part here and tell the user which parts belong in which repo (or do them
  there if asked).
- **No dependencies on them.** No imports, packages, path or git dependencies, build steps, tests,
  docs or config keys that need or name spool, weftline or omh-bridge. Dependencies only point at
  omh: omh-bridge reads and writes `.omh/`; omh does not know it exists.
- **This repo defines the `.omh/` contract.** `docs/external-contract.md` (and the code it cites)
  is the source of truth for what outside tools may read and write; other repos follow it and never
  redefine it. If an integration needs something from omh, add it here as a generic part of that
  contract that any outside tool could use, then update `docs/external-contract.md`.
- **Contract changes are breaking for outside tools.** Changing anything in
  `docs/external-contract.md` — `events.jsonl` fields or event names, `draftDigest`
  (`core/plan.ts`), the approvals drop-file rules (`pollApprovals` in `core/actions.ts`), `OMH_RUN`
  binding, run file names — must update that page and `CHANGELOG.md`, and `../omh-bridge` must be
  updated to match in the same piece of work. Code that touches these paths should keep the page
  accurate.

## Layout

- `core/` — host-neutral logic (actions, runtime, settle, routing, quota, plan, herdr/hc wrappers).
  Imports no host SDK; hosts implement the `Engine` interface in `core/host.ts`.
- `skills/` — the `oh-my-herdr` skill (what the lead model is told), its assets and scripts, plus
  the bundled `herdr` and `herdr-core` skills.
- `claudecode/` — the Claude Code plugin (`hooks/register.tsx`, `hooks/lib/engine.ts`).
  **`claudecode/core/`, `claudecode/skills/` and `claudecode/types/index.d.ts` are generated**:
  never edit them; edit `core/`, `skills/` or `core/types.ts` and run `bun scripts/sync.ts`.
- `opencode/` — the opencode V2 plugin (`src/server/`, `src/tui/`); imports `core/` and `skills/`
  directly.
- `docs/` — user docs; `CHANGELOG.md` — release notes.

## Checks

Run before calling a change done:

```sh
bun scripts/sync.ts && bun scripts/sync.ts --check   # mirrors up to date
bun test core/ opencode/                             # core + opencode tests
claude plugin test claudecode                        # Claude Code plugin tests
bun run --cwd opencode typecheck                     # tsc --noEmit
```

Tests use the fake host in `core/testing/fake-host.ts`; never call real herdr, hc, agents or
network services from tests.

## Conventions

- A behaviour change in `core/` usually needs both hosts to keep working: check `claudecode/` and
  `opencode/` wiring, and add tests next to the existing ones (`core/tests/`, `claudecode/tests/`,
  `opencode/tests/`).
- Keep docs in step with behaviour (`docs/*.md`, the skill's `SKILL.md`), in plain English.
- User-visible changes go under the next version in `CHANGELOG.md`.
- Commit subjects: short and lowercase, optionally with an area prefix (`agy: …`, `docs: …`).
  Releases are `oh-my-herdr X.Y.Z`; bump `claudecode/.claude-plugin/plugin.json` and
  `opencode/package.json` together. Work happens on `release/beta`; `main` is the default branch.
- Commit or push only when asked.
