# oh-my-herdr

OmO-style multi-agent orchestration on herdr / herdr-core. A lead (Claude Code or opencode) plans,
fans tasks out to worker agents in herdr panes or hc terminals, and verifies the results.
Everything durable is a plain file under `.omh/`. See `docs/architecture.md` for the full picture.

## Scope: omh only does the basics

This repo is the orchestration core: leads, workers, routing, quota, waves and gates, plus the
`.omh/` contract that outside tools may use (`docs/external-contract.md`: `events.jsonl`,
`runs/<run>/draft.md` and its `draftDigest`, `approvals/<run>` drop files, `OMH_RUN`). It also
carries one optional integration, `bridge/`, which is not part of the plugin. Related projects live
in sibling repos under `../` and stay independent:

| The change is about | Do it in |
| --- | --- |
| the document store: storage, REST, MCP, auth, events, `spool-client` | `../spool` |
| something weftline's core or plugin protocol does not offer (hooks, triggers, tool binding, …) | `../weftline` |
| the weftline ↔ omh integration: the spool directory protocol (`bridge/PROTOCOL.md`), `omh-bridge`, the scribe / trigger weftline plugins | `bridge/` |
| measuring whether omh is worth its cost: tasks, graders, harness, cost ledger | `bench/` |
| orchestration itself, or the generic `.omh/` contract | here, outside `bridge/` and `bench/` |

- **Decide where a change belongs before you edit.** Implement it in that place, and don't add a
  workaround in omh for something another project should provide. When a request mixes concerns, do
  the omh part here and tell the user which parts belong where (or do them there if asked).
- **`bridge/` is optional and one-way.** omh must work the same without it. Nothing outside
  `bridge/` (`core/`, `skills/`, `claudecode/`, `opencode/`, `scripts/`, the plugin manifests,
  their tests and checks) imports, builds, tests, configures or names it, and nothing ships it with
  the plugins. The one file outside it is its release workflow, `.github/workflows/bridge-*.yml`
  (GitHub requires workflows there), which only builds and tests `bridge/` and runs on `bridge-v*`
  tags, never on the plugin's own tags. `bridge/` uses omh only through the `.omh/` contract: never through `core/` code or
  other `.omh/` files. It is its own Rust / Python project with its own README and checks
  (below).
- **`bench/` is optional and one-way.** It may run omh and read `.omh/`, but nothing outside it
  imports, builds, tests or ships it. Agents under test never run inside this repository, and never
  see a `grading.md`.
- **No dependencies on sibling repos.** Outside `bridge/`: no imports, packages, path or git
  dependencies, build steps, tests, docs or config keys that need or name spool or weftline.
  `bridge/` may depend on them (path dependencies on `../../spool`, `../../weftline`).
- **This repo defines the `.omh/` contract.** `docs/external-contract.md` (and the code it cites)
  is the source of truth for what outside tools may read and write; `bridge/` follows it and never
  redefines it. If the bridge needs something from omh, add it as a generic part of that contract
  that any outside tool could use, then update `docs/external-contract.md`.
- **Contract changes are breaking for outside tools.** Changing anything in
  `docs/external-contract.md` — `events.jsonl` fields or event names, `draftDigest`
  (`core/plan.ts`), the approvals drop-file rules (`pollApprovals` in `core/actions.ts`), `OMH_RUN`
  binding, run file names — must update that page and `CHANGELOG.md`, and `bridge/` must be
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
- `graph/` — the optional, read-only task graph (`docs/graph.md`): `graph/core/` reads `.omh/` and lays
  the graph out; `graph/tui/` draws it in a terminal (the herdr plugin, `herdr-plugin.toml`) and
  `graph/app/` as a Herdr app mod. It may import `core/`; nothing imports it. The mod's
  `core.js` is generated from `graph/core/` by `bun scripts/sync.ts`: never edit it.
- `docs/` — user docs; `CHANGELOG.md` — release notes.
- `bridge/` — optional weftline ↔ omh integration over spool (Rust daemon `daemon/`, weftline
  plugins `weftline/`, `PROTOCOL.md`). Not part of the plugin; see `bridge/README.md`.
- `bench/` — the experiment comparing omh with a single agent (design in `bench/README.md`). Not part
  of the plugin.

## Checks

Run before calling a change done:

```sh
bun scripts/sync.ts && bun scripts/sync.ts --check   # mirrors up to date
bun test core/ opencode/ graph/                      # core, opencode and task graph tests
claude plugin test claudecode                        # Claude Code plugin tests
bun run --cwd opencode typecheck                     # tsc --noEmit
```

For a change in `bridge/` (needs a `spool` checkout beside this repo), run instead, from `bridge/`:

```sh
cargo test --workspace   # daemon, with fake hc / herdr
make plugin-test         # scribe and trigger weftline plugins
make image-test          # after a change to docker/ or the plugins: the omh-weftline image
```

Releasing the bridge (tag `bridge-vX.Y.Z`, binaries and the `omh-weftline` image) is described in
`bridge/README.md`; it is versioned separately from the plugin.

A change to the `.omh/` contract runs both sets.

Tests use the fake host in `core/testing/fake-host.ts`; never call real herdr, hc, agents or
network services from tests.

## Conventions

- A behaviour change in `core/` usually needs both hosts to keep working: check `claudecode/` and
  `opencode/` wiring, and add tests next to the existing ones (`core/tests/`, `claudecode/tests/`,
  `opencode/tests/`).
- Keep docs in step with behaviour (`docs/*.md`, the skill's `SKILL.md`), in plain English.
- User-visible changes go under the next version in `CHANGELOG.md`.
- Commit subjects: short and lowercase, optionally with an area prefix (`agy: …`, `docs: …`).
  Releases are `oh-my-herdr X.Y.Z`; bump `claudecode/.claude-plugin/plugin.json`,
  `opencode/package.json` and `herdr-plugin.toml` together. Work happens on `release/beta`; `main` is the default branch.
- Commit or push only when asked.
