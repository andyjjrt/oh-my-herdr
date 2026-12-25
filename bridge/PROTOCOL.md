# Directory protocol

This is the contract between the front-end plugin (Discord + scribe, through weftline) and the omh bridge daemon. It is a set of key conventions on top of a [spool](../../spool/README.md) store; spool itself does not know about it. Change both sides of this repository together when the protocol changes.

The bridge talks to oh-my-herdr only through the `.omh/` contract in [`docs/external-contract.md`](../docs/external-contract.md), which is authoritative and is not redefined here. Every reference below to events, `draft.md`, `lead.json`, `finished.json`, approval drop files or `OMH_RUN` means the definitions on that page.

## Overview

Everything for one project lives directly under `{root}/{project}/`, where `{root}` is the bridge's `spool_root` setting (default `omh`; multi-level prefixes such as `omh/v2` are allowed, but it must not be empty, contain `..` or `//`) and `{project}` is the project name. Keys under a project are not nested any further.

- The **plugin** writes `requests/`, `feedback/`, `intent/`, and creates `project.md` with `state: pending`.
- The **bridge** writes `drafts/`, `status.md`, `log/`, and writes the validation result (`ok` or `error`) back to `project.md`.
- Request, feedback and draft content is never pasted into a prompt or command line by the bridge. Prompts name only validated IDs and spool keys; leads read the content themselves over the spool MCP.

Conditional writes keep both sides safe under retries and concurrency:

- Immutable keys under `requests/`, `intent/`, `feedback/` and `log/` are created with `If-None-Match: *`.
- Mutable keys use compare-and-swap (`If-Match: <etag>`, re-read and retry on a 412 conflict): the plugin for `project.md`, the bridge for `project.md` and `status.md`.
- `status.md` has one writer, the bridge; its mirror, intent and health loops all update it through the same CAS helper. The one exception is marking a request `deferred` or `rejected` (see Request states), which a person or tool may do with the same CAS rule; the bridge preserves such edits.

The plugin watches only `drafts/`, `status.md` (only the `submissions` map) and `project.md`. It also reads `status.md`'s `requests` map on demand, without watching it: to compute the unplanned requests for `plan_submit` and to answer `project_status`. `status.md` also carries `runs`, `intent_cursor` and `processed_intents`; these are bridge-internal. The plugin reads `runs.<run>.state` in only two places, and never relays it to Discord: to skip drafts of runs already past approval when it backfills cards, and as a pre-check before filing a `cancel` intent (the bridge enforces cancellation either way).

If an existing `status.md` cannot be parsed, the bridge logs an error and skips it without overwriting it.

## Keys

All keys are relative to `{root}/{project}/`.

| Key | Written by | Conditional write | Contents |
| --- | --- | --- | --- |
| `project.md` | plugin creates and resends; bridge writes back the result | plugin: `If-None-Match: *` first, then CAS `If-Match: <etag>` on retry; bridge: CAS `If-Match: <etag>` | Project registration and validation state (`pending` → `ok` or `error`). |
| `requests/{id}.md` | plugin | `If-None-Match: *` | Request body, plain markdown. The bridge never reads the body; the triage lead reads it over the spool MCP. `{id}` is a valid ID. |
| `intent/{ulid}.md` | plugin | `If-None-Match: *` | Immutable intent: YAML frontmatter naming one of the four kinds below; the body is ignored. `{ulid}` is a valid ULID. Any other filename under `intent/` (such as `README.md`) is ignored without touching `status.md`. |
| `feedback/{run}-{ulid}.md` | plugin | `If-None-Match: *` | Revise feedback, plain markdown. The bridge never reads the body; the revise lead reads it over the spool MCP. The key must pass the feedback key rule (see Validation rules). |
| `drafts/{run}.md` | bridge | unconditional overwrite (`Precondition::None`) | Mirrored draft: YAML frontmatter `{run, digest, covers, submission, updated_at}` followed by the current `.omh/runs/{run}/draft.md` text. |
| `status.md` | bridge (single writer) | CAS `If-Match: <etag>` retry loop | Project state in YAML frontmatter (`submissions`, `requests`, `runs`, `intent_cursor`, `processed_intents`) plus a markdown body (default `# Project Status`). |
| `log/{ulid}.md` | bridge | `If-None-Match: *` (through `append_log` or a deduplication key) | Append-only human-readable log entries for intents, launches, rejections, timeouts, cancellations and errors. |

## Frontmatter formats

All IDs and digests are written as strings, even when they look numeric; every reader checks the scalar type and never lets YAML 1.1 read values such as `12345678`, `yes` or `no` as numbers or booleans. Always quote digest values, and quote any ID that YAML could read as a number or boolean.

### `project.md`

```yaml
name: omh                          # string; must equal {project} and match the ID rule
requested_by: "discord/1:21:11"    # string; plugin session that ran /settings (debug record)
state: pending                     # pending | ok | error
error: null                        # string | null; set only when state=error
repo: null                         # string | null; canonical repo path, set only when state=ok
updated_at: "2026-12-20T15:00:00Z" # string; RFC 3339
```

The plugin reads `state`, `error` and `repo`. The other fields are informational.

### Intent files

An intent is a markdown file at `intent/{ulid}.md`. Its YAML frontmatter has `kind` and the fields for that kind:

| `kind` | Required fields | Optional fields | What it does |
| --- | --- | --- | --- |
| `triage` | `requests: list[string]` (non-empty) | `requester_session: string` | Starts one disposable triage lead for this submission (see Submissions). |
| `revise` | `run: string`, `feedback: string` | `requester_session: string` | Starts one disposable revise lead bound to `run` (see Submissions). |
| `approve` | `run: string`, `digest: string` | `requester_session: string` | Launches the execution lead and drops the approval file (see Approval). |
| `cancel` | `run: string` | `requester_session: string` | Cancels an unapproved draft (see Request states). |

```markdown
---
kind: triage
requests: [req-1, req-2]
---
```

```markdown
---
kind: revise
run: 20261220-fix-login
feedback: omh/travel-spend/feedback/20261220-fix-login-01J...
---
```

```markdown
---
kind: approve
run: 20261220-fix-login
digest: "1a2b3c4d"
---
```

```markdown
---
kind: cancel
run: 20261220-fix-login
---
```

`cancel` always names a run. There is no project-wide cancel: approved runs are closed in the CLI.

### `drafts/{run}.md`

```yaml
run: 20261220-fix-login            # string; valid ID
digest: "a1b2c3d4"                 # string; ^[0-9a-f]{8}$ (always quoted)
covers: [req-1, req-2]             # list[string]; parsed from the draft's covers: line, [] when absent
submission: "01J..."               # string | null; triage intent ULID that produced this draft
updated_at: "2026-12-20T15:01:00Z" # string; RFC 3339
```

The body is the current `.omh/runs/{run}/draft.md` text. `digest` is recomputed from that file on every mirrored draft, never taken from the event. A revise keeps the original `submission`. The bridge overwrites `drafts/{run}.md` on every `draft` event.

### `status.md`

```yaml
intent_cursor: "01J..."            # string | null; pruned watermark ULID
processed_intents:                 # list[string]; sorted, unique, uppercase ULIDs above intent_cursor
  - "01J..."
submissions:                       # map[submission ULID -> SubmissionStatus]; plugin reads this
  "01J...":
    state: drafting                # drafting | done | failed
    lead: "hc:t12"                 # string | null; disposable triage lead address
    requests: [req-1, req-2]       # list[string]; request IDs sent in this submission
    uncovered: []                  # list[string]; requests not covered by any draft when triage ended
    reason: null                   # string | null; failure/timeout reason when state=failed
    started_at: "2026-12-20T15:00:05Z" # string; RFC 3339
    updated_at: "2026-12-20T15:02:00Z" # string; RFC 3339
requests:                          # map[request ID -> RequestStatus]
  req-1:
    state: in_draft                # unplanned | submitted | in_draft | approved | done | deferred | rejected
    submission: "01J..."           # string | null; current submission ULID
    run: 20261220-fix-login        # string | null; run covering the request
    reason: null                   # string | null; deferred/rejected reason or latest return reason
    updated_at: "2026-12-20T15:02:00Z" # string; RFC 3339
runs:                              # map[run ID -> RunStatus]; bridge-internal (plugin reads only state, see above)
  "20261220-fix-login":
    state: draft                   # draft | revising | queued | launching | approved | running | alert | finished | closed | cancelled | gone | approval_rejected
    submission: "01J..."           # string | null; source triage submission ULID
    covers: [req-1, req-2]         # list[string]; covers of the latest draft
    revise_lead: null              # string | null; live disposable revise lead address
    lead: null                     # string | null; execution lead address
    worktree: null                 # string | null; execution lead worktree path
    approved_digest: null          # string | null; digest being approved or queued
    last_event: "draft"            # string | null
    wave: null                     # u64 | null
    at: "2026-12-20T15:02:00Z"     # string | null; RFC 3339
```

- **Plugin-readable:** in `status.md`, only `submissions`; in `project.md`, `state` with `error` and `repo`. The plugin uses `submissions.<ulid>.state == done` with non-empty `uncovered`, and `submissions.<ulid>.state == failed` with `reason`, to notify the channel.
- **Bridge-internal:** `runs` (never posted to Discord; the plugin reads only `runs.<run>.state`, for the backfill skip and the cancel pre-check), `intent_cursor` and `processed_intents`. `requests` holds the request states in the state machine below.
- The bridge preserves the markdown body of `status.md` when it updates the frontmatter.
- `runs.<run>.state` is bridge bookkeeping derived from the approval flow and the mirrored lifecycle events; the plugin must not display it.

## Validation rules

- **IDs** (`{project}`, request IDs, run IDs, feedback path segments): `^[A-Za-z0-9._-]{1,80}$`, excluding `.` and `..`.
- **Digests**: `^[0-9a-f]{8}$` — 8 lowercase hex digits, the `draftDigest` function defined in [`docs/external-contract.md`](../docs/external-contract.md).
- **ULIDs**: 26-character Crockford Base32, `[0-7][0-9A-HJKMNP-TV-Z]{25}`. Lowercase is accepted and normalized to uppercase. Used for intent filenames, log keys and submission IDs. A file under `intent/` whose name is not a valid ULID (for example `README.md`) is ignored completely and does not touch `status.md`.
- **Feedback key**: the `feedback` field of a `revise` intent is a full spool key. It must start with `{root}/{project}/feedback/`; the remainder must be one or more `/`-separated segments, each a valid ID, with no `..` segment and no leading or trailing `/`. By convention the plugin names it `{root}/{project}/feedback/{run}-{ulid}.md`, where `{run}` is the target run and `{ulid}` is the intent's ULID.
- **Intent fields**: `kind` must be one of the four kinds; required fields must be present and correctly typed; `triage.requests` must be non-empty with valid IDs (duplicates are removed); `run` must be a valid ID; `digest` must match the digest rule; `feedback` must pass the feedback key rule. Extra frontmatter fields are ignored — the plugin adds `requester_session` (the weftline session that filed the intent) and the bridge ignores it.
- **Invalid intents** (unknown `kind`, missing required field, wrong type, or any invalid value): rejected. The bridge writes a log entry, takes no other action, and records the normalized ULID in `processed_intents` so the intent is not retried.
- **YAML typing**: every ID and digest is written and read as a string; check scalar types instead of coercing, so values such as `12345678`, `yes` or `no` are never read as numbers or booleans (quote digest values and any such ID when writing).

### Intent processing order

The bridge records each processed intent's normalized uppercase ULID in `status.md` under `processed_intents` (sorted, unique). Processed IDs are tracked individually rather than by one maximum cursor, so out-of-order ULIDs (clock skew, concurrent producers) are all processed without skipping. Any ULID in `processed_intents` or `<= intent_cursor` is skipped as already processed. A transient processing failure does not mark the intent processed; it is retried.

To keep `status.md` bounded, the bridge prunes a contiguous oldest prefix of `processed_intents` when entries are more than 7 days older than the newest processed ULID or when the set exceeds 512 entries, folding the highest pruned ULID into `intent_cursor`. Before advancing `intent_cursor`, it lists the project's `intent/` keys and stops pruning before the smallest unprocessed valid ULID, so pending older intents are never skipped. On load, `intent_cursor` is validated and normalized to uppercase; an invalid legacy value (such as `README`) is dropped with a warning so the project is rescanned.

A trailing log append failure is logged as a warning and never causes an intent to be re-executed.

## Project registration

`project.md` is the only way a project is registered or re-checked. `bridge.yaml` holds machine settings only (`spool_root`, `projects_root`, backend, tokens, limits); projects are not listed there.

The state machine is `pending → ok | error`:

| Transition | Writer | What happens |
| --- | --- | --- |
| (none) → `pending` | plugin | `/settings project:<name>` creates `project.md` with `If-None-Match: *`: `name`, `requested_by`, `state: pending`, `error: null`, `repo: null`, `updated_at`. |
| `error` → `pending` | plugin | The plugin CAS-updates an existing `error` file back to `pending` so the bridge validates again. |
| `ok` → `pending` | plugin (optional) | If `project.md` is already `ok`, the plugin may bind the channel directly without rewriting it, or CAS it to `pending` to force re-validation. |
| `pending` → `ok` | bridge | Validation passes: CAS-write `state: ok`, `repo: <canonical repo path>`, `error: null`, `updated_at`. The bridge then starts the project's mirror, intent and health loops. |
| `pending` → `error` | bridge | Validation fails: CAS-write `state: error`, `error: <short reason>`, `repo: null`, `updated_at`. The reason is short and does not expose host paths outside the project. |

**Name rule:** `{project}` in the spool path and `name` in the frontmatter must be identical and must match the ID rule (`^[A-Za-z0-9._-]{1,80}$`, not `.` or `..`).

**Path resolution happens on the bridge machine under `projects_root`; the plugin never sends paths.** The bridge validates, in order:

1. The name rule.
2. `projects_root` exists and is a directory (canonicalized at startup and again on each validation).
3. Candidate `<projects_root>/<name>` exists, and after canonicalizing all symlinks its path is strictly inside the canonical `projects_root` (not equal to it, not outside it). An existing `<name>-worktrees` directory beside the repo is checked the same way.
4. The candidate is a git repository: `.git` exists and `git -C <canonical repo> rev-parse --git-common-dir` exits 0, which also locates the project's `.omh/` as described in the contract.

On success the bridge derives `repo = <canonical repo>`, `worktree_root = <projects_root>/<name>-worktrees`, and `prefix = <spool_root>/<name>`. Only `repo` is written back to spool (in `project.md`).

The plugin watches `project.md`: `ok` enables the channel binding and reports success with the repo name; `error` clears the pending binding and reports the reason. Unbinding or re-binding a channel in Discord never deletes spool data or stops running runs; the bridge keeps watching every project whose `project.md` is `ok`.

## Submissions

### Triage

Every accepted `triage` intent starts **one disposable triage lead**; the intent's ULID (`U`) is the submission ID. The lead runs in the project's main checkout as an unbound session (no `OMH_RUN`) with backend labels `bridge=omh`, `project=<name>`, `role=triage`, `submission=<U>`. The bridge sends it a fixed prompt naming the project prefix and the accepted request IDs. The lead reads the requests over the spool MCP and writes drafts with `omh_status draft`, each with a `covers:` line.

Eligibility: `requests` must be non-empty with valid IDs; duplicates are removed. A request is accepted only if it is absent from `status.requests` or its state is `unplanned`. Requests that are already `submitted`, `in_draft`, `approved`, `done`, `deferred` or `rejected` are skipped and logged. Each accepted request becomes `submitted` with `submission = U`, `run = null`, `reason = null`. If no request remains, no lead is started; `submissions.<U>` is recorded with `state: failed`, `requests: []` and a short `reason`, and the intent is logged and marked processed.

`submissions.<U>` in `status.md` has these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `state` | `drafting \| done \| failed` | Set to `drafting` before the prompt is sent; `done` or `failed` once the lead has been closed and settled. |
| `lead` | string \| null | Backend address of the triage lead (`hc:<address>` or a herdr pane ID); `null` once closed. |
| `requests` | list[string] | The accepted request IDs sent in this submission. |
| `uncovered` | list[string] | Requests not covered by any draft when triage ended; `[]` while drafting. |
| `reason` | string \| null | Short failure/timeout reason when `state == failed`. |
| `started_at`, `updated_at` | RFC 3339 string | Timestamps. |

**Settling a triage lead.** The health loop tracks the lead's backend status:

- **Idle (normal end):** once the lead has started working (entered `Working`, or about 10 s have passed, or a `draft` event from its session was seen) and `Backend::status` reports `Idle` or `Done` on two consecutive checks about 5 s apart, the bridge closes the lead and settles the submission as `done`:
  1. A request counts as covered when it appears in `covers` of a mirrored draft on record.
  2. Set `submissions.<U>.state = done`, `lead = null`, `uncovered = [uncovered request IDs]`, `updated_at`.
  3. Every uncovered request still in `submitted` with `submission == U` returns to `unplanned`: clear `submission`, set `reason`, `updated_at`.
  4. Write a log entry.
- **Gone:** if at least one draft was mirrored for the submission, settle as `done` above; if no draft was produced, settle as `failed`.
- **Failed:** starting the lead fails, `wait_ready` times out (60 s), sending the prompt fails, the execution timeout elapses (default 15 minutes, `triage_timeout_secs` in `bridge.yaml`), the lead stays `Blocked` for more than 5 minutes, or the lead is `Gone` with no draft. Then:
  1. Set `submissions.<U>.state = failed`, `reason = <short reason>`, `lead = null`, `updated_at`.
  2. Every request still `submitted` with `submission == U` returns to `unplanned` (clear `submission`, set `reason`, `updated_at`).
  3. Write a log entry. The `status.md` update is authoritative: if the log append fails, the bridge logs a warning and the status stands.

The plugin reacts to `submissions.<U>.state`: `done` with a non-empty `uncovered` opens a side run listing the uncovered requests that returned to `unplanned`; `failed` opens a side run with `reason` and tells the channel that unplanned requests were returned.

### Revise

A `revise` intent (`run`, `feedback`, ULID `U`) starts **one disposable revise lead**, bound to the draft run with `OMH_RUN=<run>` in its environment. It runs in the project's main checkout (not the execution worktree) with backend labels `bridge=omh`, `project=<name>`, `role=revise`, `run=<run>`, `intent=<U>`. The fixed prompt names the run and the feedback key; the lead reads the feedback over the spool MCP and updates the draft with `omh_status draft` without `name` (the `OMH_RUN` binding selects the run). The bridge records the lead in `runs.<run>.revise_lead` and sets `runs.<run>.state = revising` while it is alive.

Validation: `run` must be a valid ID and `runs.<run>.state` must be an unapproved draft state — `draft` or `approval_rejected`. A `revising` run already has a revise lead: the intent is left unprocessed, logged and retried after that lead closes (if the run leaves the draft states first, the intent is rejected, logged and marked processed). A revise for a run that is `queued`, `launching`, `approved`, `running`, `alert`, `finished`, `closed`, `cancelled` or `gone` is rejected, logged and marked processed.

Settling: when the lead becomes idle (same detection as triage), the bridge closes it, clears `runs.<run>.revise_lead`, returns `runs.<run>.state` to `draft`, and logs. On timeout (default 15 minutes), after 5 minutes `Blocked`, on a send failure, or on `Gone`, the bridge closes the lead if alive, clears `revise_lead`, returns the state to `draft` keeping the last valid draft, and logs. A mirrored `draft` while the lead is alive updates `drafts/{run}.md` and keeps the run `revising`. Revise never changes request states directly; the mirrored `draft` event (if the digest or `covers:` changed) drives the request state machine.

### Dispatch is recorded before the prompt is sent

Triage and revise leads follow the same crash-safe order:

1. **Find before starting.** Before starting a lead, the bridge searches the backend for an existing lead carrying the intent's label: `submission=<U>` for triage, `intent=<U>` for revise. A live match is adopted instead of starting a second lead.
2. **Record, then send.** In one CAS update of `status.md` — before calling `backend.send` — the bridge writes the dispatch record and marks the ULID processed:
   - triage: `submissions.<U>` with `state: drafting`, `lead: <address>`, `requests`, `uncovered: []`, `reason: null`, `started_at`, `updated_at`, the accepted requests set to `submitted` with `submission: U`, and the normalized ULID added to `processed_intents`;
   - revise: `runs.<run>.revise_lead = <address>`, `runs.<run>.state = revising`, and the normalized ULID added to `processed_intents`.
   Then it calls `backend.send(address, prompt)`.

If the bridge crashes before the `status.md` write, the next scan or the startup recovery finds the lead by its labels, writes the record and sends the prompt once. If it crashes after the write — before or after `send` — the ULID is already in `processed_intents`, so the prompt is never sent a second time; the health loop adopts the lead from `status.md` (`submissions.<U>.lead` or `runs.<run>.revise_lead`) and closes it on idle or marks it failed on timeout. A lead that never received its prompt simply goes idle and is closed with all its requests uncovered, a safe no-op.

On startup the bridge calls `backend.find({bridge: "omh", project: <name>})` and closes any orphan `triage` or `revise` lead that is not recorded in `status.md`; recorded live leads are handed to the health loop.

At most `max_triage_parallel` disposable triage and revise leads run at once (default 2, separate from `max_parallel` for execution leads). An intent above the cap stays unprocessed and is picked up when a lead closes.

## Request states

`status.md` `requests.<id>.state` has seven states. A request whose ID is absent from `status.requests` (but whose `requests/{id}.md` exists) is treated as `unplanned`.

- `unplanned` — waiting to be planned
- `submitted` — sent in a triage submission
- `in_draft` — covered by a draft
- `approved` — approved for execution
- `done` — finished
- `deferred`, `rejected` — set aside

| From | To | Event | Writer | Notes |
| --- | --- | --- | --- | --- |
| — (no entry) | `unplanned` | plugin creates `requests/{id}.md` | plugin (implicit) | Absent from `status.requests` means `unplanned`. |
| `unplanned` | `submitted` | bridge accepts a `triage` intent (ULID `U`) | bridge (intent) | Sets `submission = U`, `run = null`, `reason = null`. |
| `submitted` | `in_draft` | bridge mirrors a draft whose `covers:` includes the request | bridge (mirror) | Sets `run = <run>`. If another draft already covers the request, log a warning and keep the first run; never overwrite an `approved` run. |
| `submitted` | `unplanned` | triage ends `done` and the request is in no draft's `covers:` | bridge (health) | Clears `submission`; lists the request in `submissions.<U>.uncovered`; plugin notifies the channel. |
| `submitted` | `unplanned` | triage ends `failed` (or times out) | bridge (intent / health) | Clears `submission`; sets `reason`; plugin notifies the channel. |
| `in_draft` | `in_draft` | draft revised (digest changes, `covers:` still includes the request) | bridge (mirror) | No state change. |
| `in_draft` | `unplanned` | draft revised and no longer lists the request in `covers:` | bridge (mirror) | Clears `run` and `submission`; sets `reason`. |
| `in_draft` | `unplanned` | bridge accepts `cancel {run}` (unapproved draft) | bridge (intent) | Clears `run` and `submission`; sets `runs.<run>.state = cancelled` if `.omh/runs/{run}/draft.md` exists; closes any revise lead. |
| `in_draft` | `approved` | bridge mirrors the `approved` event in `.omh/events.jsonl` (or confirms the approval drop took effect) | bridge (mirror) | Keeps `run`. From here the plugin does not track progress. |
| `approved` | `done` | bridge mirrors a `finished` event, or a `closed` event when `.omh/runs/{run}/finished.json` exists | bridge (mirror) | Terminal; never returns to `unplanned`. |
| `approved` | `unplanned` | bridge mirrors a `closed` event with no earlier `finished` event and no `.omh/runs/{run}/finished.json` | bridge (mirror) | Clears `run` and `submission`; sets `reason = "run closed without finishing"`. |
| `unplanned` / `submitted` / `in_draft` | `deferred` / `rejected` | a person or tool marks `requests.<id>` as `deferred` or `rejected` (`reason` optional) | bridge / manual edit of `status.md` with CAS | Excluded from new triage intents; no longer `unplanned`. |

**Returns to `unplanned`** happen only in these cases:

1. **Draft cancelled** — `cancel {run}` on an unapproved draft (`in_draft` requests covered by that run).
2. **Revised draft dropped the request** — the request is no longer in the draft's `covers:`.
3. **Triage covered nothing** — triage ended `done` without any draft covering the request (listed in `submissions.<U>.uncovered`; plugin notifies the channel).
4. **Triage failed or timed out** — `submissions.<U>.state = failed` (plugin notifies the channel).
5. **Run closed without finishing** — an approved run's `closed` event arrives, with no earlier `finished` event and no `.omh/runs/<run>/finished.json`. This is judged only from those omh signals; if either exists, the requests become `done` instead. An execution lead going `gone` does not return requests by itself; they wait for the user's `closed` event.

`cancel` is accepted only while the run is an unapproved draft: `runs.<run>.state` is `draft`, `revising`, `approval_rejected`, or `queued` before `plan.md` is written. A `cancel` for an unknown run, or for a run in `launching`, `approved`, `running`, `alert` or a terminal state (`finished`, `closed`, `cancelled`, `gone`), is rejected, logged and marked processed. Approved runs are cancelled or closed in the CLI.

## `covers:` line

The triage lead must state which requests a draft covers on a line in the draft body, after the `# Title` line (not in YAML frontmatter, because oh-my-herdr shows the first non-blank line as the run's title):

```markdown
# Add pagination to orders

covers: req-1, req-2

...plan body...
```

`covers: [req-1, req-2]` is also accepted, and `covers: []` or `covers:` means no requests. The key is case-insensitive and the first `covers:` line in the raw draft text wins; duplicates are removed and surrounding quotes are stripped.

If a draft omits `covers:` or the line cannot be parsed, `covers` is `[]`. The draft is still mirrored to `drafts/{run}.md` and a card is posted for review, but it covers no requests: requests waiting in the submission are not moved to `in_draft`, and when triage ends they appear in `submissions.<U>.uncovered` and return to `unplanned`. A member may still approve the draft, ask for changes to add `covers:`, or plan the returned requests again.

## Approval

An `approve` intent (`run`, `digest`) follows this sequence:

1. **Validate.** `run` must be a valid ID and `digest` must match the digest rule. The run must not already be approved (`approved`, `running`, `alert`) or terminal (`finished`, `closed`, `cancelled`, `gone`); `launching` is resumed, not rejected. `.omh/runs/<run>/draft.md` must exist and its recomputed digest must equal `digest`. Otherwise the intent is rejected, logged and marked processed. A live execution lead is never duplicated and its approval file is never dropped twice.
2. **Clear any revise lead.** A revise lead is bound with `OMH_RUN=<run>`, so it would claim an approval drop file itself. The bridge waits for a live `runs.<run>.revise_lead` to close (or closes it) before starting the execution lead; if it cannot be cleared, the intent is rejected and logged. The approval file is dropped only while `revise_lead` is null.
3. **Queue if needed.** If the project already has `max_parallel` active execution runs (`approved`, `running`, `alert`), or the draft's `owns:` lines overlap an active run's, the bridge records `runs.<run>.state = queued` and `approved_digest = digest` and stops. A later drain launches queued runs when a slot frees, re-checking `.omh/runs/<run>/draft.md` against `approved_digest` first: if the draft is missing or its digest differs, the run returns to `draft` with `approved_digest` cleared and no lead is started. Likewise, if a `draft` event arrives while the run is `queued` and the new digest differs from `approved_digest`, the run returns to `draft` and `approved_digest` is cleared, and `approval_rejected` is logged.
4. **Launch.** The bridge records `runs.<run>.state = launching`, `worktree = <worktree_root>/<run>` and `approved_digest = digest` in `status.md`, creates or reuses the git worktree at `<worktree_root>/<run>`, and starts an execution lead there with `OMH_RUN=<run>` and labels `bridge=omh`, `project=<name>`, `role=exec`, `run=<run>`. A replay from `launching` recovers a live lead by its labels (`backend.find`) instead of starting another, and records its address in `runs.<run>.lead`.
5. **Wait for the lead.** The bridge waits for the lead to be ready and for `.omh/runs/<run>/lead.json` to name the lead's exact address and canonical worktree root. It does not wait for a `bound` event: an `OMH_RUN` session writes `lead.json` on startup without one.
6. **Drop the approval file.** Only if `runs.<run>.revise_lead` is null, `.omh/runs/<run>/draft.md` still exists and its digest still equals `digest`: write `.omh/approvals/.<run>.tmp` containing `<digest>\n`, then rename it to `.omh/approvals/<run>`. If `draft.md` is gone but `.omh/runs/<run>/plan.approved` holds `digest` (a replay after the lead already claimed an earlier drop), the run is already approved: skip the drop and go to step 7. Otherwise, if the draft is gone or the digest changed, the bridge does not drop the file and does not mark the run `approved`: it closes the execution lead it started, logs the reason, returns the run to `draft` and clears `approved_digest`.
7. **Record approval.** Set `runs.<run>.state = approved` with `lead`, `worktree` and `approved_digest`, and log. The execution lead claims the drop file, moves `draft.md` to `plan.md`, and logs the `approved` event; the mirror then moves the run's requests from `in_draft` to `approved`. If the lead rejects the drop file (`approval_rejected` event), `runs.<run>.state` becomes `approval_rejected`, requests stay `in_draft`, and the draft can be revised or approved again.

After approval the plugin does not track progress: no running, alert or finished state, and no cancel, is shown or offered in Discord. Members check the CLI. The bridge keeps mirroring `finished` and `closed` events into `runs` and the request states only so requests stay correct.

## Local `.omh/` files

- The bridge integrates with oh-my-herdr only through the contract in [`docs/external-contract.md`](../docs/external-contract.md); it never reads or writes other `.omh/` files.
- The bridge approves a run by writing `.omh/approvals/.<run>.tmp` and renaming it to `.omh/approvals/<run>`; this relies on oh-my-herdr 0.5.2 or later ignoring dotfiles in `approvals/`.
- It drops the approval file only after an execution lead started with `OMH_RUN=<run>` has written `.omh/runs/<run>/lead.json` naming its own address and canonical worktree root, while no revise lead for the run is alive and `.omh/runs/<run>/draft.md` still exists with the matching digest.
- oh-my-herdr writes files under `.omh/runs/<run>/` atomically (dotfile + rename); the bridge reads named files only (`draft.md`, `plan.md`, `lead.json`, `finished.json`, `closed.json`, ...) and never lists a run directory, so temp `.<name>` files are never picked up.
- Leads may patch `draft.md` in place (`omh_status draft` with `edits`), and a revise lead does so through its `OMH_RUN=<run>` binding; the mirrored `digest` is always recomputed from the current draft file, not taken from the event.
- The bridge tails `.omh/events.jsonl` with its own persisted offset and tolerates a partial trailing line (never consuming a last line without a newline). It reads `draft`, `approved`, `approval_rejected`, `unbound`, `blocked_report`, `finished` and `closed` and ignores unknown event names and fields. `draft`, `approved`, `finished` and `closed` drive drafts and request states; `unbound` clears the lead; `blocked_report` goes to `log/`.
- An `OMH_RUN` session writes `lead.json` on startup and takes the run over from any other session; this does not log a `bound` event. Execution lead readiness is judged from `lead.json`, never from a `bound` event.

## Changes from v1

- **Batches removed.** Every key lives directly under `{root}/{project}/`; there is no `batches/{batch}/` level, and one ID rule applies everywhere.
- **`coverage.md` removed.** Request status is tracked in `status.md` under `requests`, with `deferred`/`rejected` states replacing the old `decisions` map; `status.md` drops `triage_lead`.
- **Whole-batch cancel removed.** `cancel` requires `run` and works only on unapproved drafts; approved runs are closed in the CLI.
- **Disposable triage and revise leads.** One lead per intent, with backend labels, idle/timeout/`Gone` handling and record-before-send idempotency, instead of one long-lived triage lead per batch.
- **Background reports and the standalone trigger removed.** The front-end plugin watches `drafts/`, `status.md` (`submissions`) and `project.md` and opens side runs itself.
- **Project registration on spool.** `project.md` (`pending → ok | error`, driven by `/settings`); `projects:` was removed from `bridge.yaml` and paths resolve on the bridge machine under `projects_root`.
- **Tool renames:** `batch_open` → `plan_submit`, `batch_status` → `project_status`.
- `drafts/{run}.md` adds `submission`; `status.md` adds `submissions` and `requests`; `runs` is bridge-internal.
