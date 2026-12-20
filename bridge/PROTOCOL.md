# Directory protocol

This is the contract between requesters (weftline, through its plugins) and the omh bridge. It is a set of key conventions on top of a [spool](../../spool/README.md) store; spool itself does not know about it. Change both sides of this repository together when the protocol changes.

Everything lives under the project's `<prefix>` (the bridge project's `prefix`, which defaults to the project code and may be multi-level, for example `omh/travel-spend` when all projects share one spool root). Requesters write requests, intents, and feedback; the bridge writes drafts, coverage, status, and logs.

| Key | Written by | Contents |
| --- | --- | --- |
| `{prefix}/requests/{request-id}.md` | requester | Request documents. The triage lead reads them over the spool MCP; the bridge never reads or copies their content. |
| `{prefix}/batches/{batch}/intent/{ulid}.md` | requester | Intent (YAML frontmatter, kinds below). The filename stem must be a valid 26-character Crockford Base32 ULID (first char `0`–`7`; lowercase is accepted and normalized to uppercase). Other filenames under `intent/` (such as `README.md`) are ignored without touching `status.md`. The body is ignored. |
| `{prefix}/batches/{batch}/feedback/{name}.md` | requester | Feedback for a revise intent. The triage lead reads it from spool; the bridge never pastes its content. |
| `{prefix}/batches/{batch}/drafts/{run}.md` | bridge | Mirrored draft: YAML frontmatter `{run, digest, covers, updated_at}` followed by the original `.omh/runs/<run>/draft.md` body. |
| `{prefix}/batches/{batch}/coverage.md` | bridge | Recomputed on every mirrored draft: frontmatter `ok: true|false`, a per-request table, and an `## Errors` list when not ok. |
| `{prefix}/batches/{batch}/status.md` | bridge | Batch state in YAML frontmatter (`triage_lead`, `intent_cursor`, `processed_intents`, `requests`, `decisions`, `runs`) with a markdown body (default `# Batch Status`). Clients may add `decisions` with a conditional update. If an existing `status.md` cannot be parsed, the bridge logs an error and skips it without overwriting. |
| `{prefix}/batches/{batch}/log/{ulid}.md` | bridge (`append_log`) | Append-only human-readable log lines for intents, approvals, cancellations, and health checks. |

## Intent file format

An intent is a markdown file at `{prefix}/batches/{batch}/intent/{ulid}.md` whose filename stem is a valid 26-character Crockford Base32 ULID (`[0-7][0-9A-HJKMNP-TV-Z]{25}`; lowercase is accepted and normalized to uppercase). Any other filename under `intent/` is ignored completely without touching `status.md`.

The YAML frontmatter names one of four whitelisted `kind`s. Batch, run, and request IDs must match `^[A-Za-z0-9._-]{1,80}$`; digests are 8 lowercase hex characters. An optional `batch` field must match the batch in the path. Unknown kinds and invalid fields are rejected, logged, and marked processed.

```markdown
---
kind: triage
requests: [req-1, req-2]
---
```

```markdown
---
kind: revise
run: 20261219-feature-a
feedback: omh/travel-spend/batches/b1/feedback/fb1.md
---
```

```markdown
---
kind: approve
run: 20261219-feature-a
digest: 1a2b3c4d
---
```

```markdown
---
kind: cancel
run: 20261219-feature-a   # omit run to cancel the whole batch
---
```

- `triage` requires a non-empty `requests` list; it records the requests in `status.md` and sends the triage prompt to the batch's triage lead. If `triage_lead` is already set and alive (or discoverable via backend labels), it is reused instead of starting a second lead.
- `revise` requires `run` and `feedback`; the feedback key must be under the same batch's `feedback/` prefix.
- `approve` requires `run` and `digest`; the digest must equal the `digest` in the mirrored draft's frontmatter and the run must not be in a terminal state (`finished`, `closed`, `cancelled`, `gone`). Before starting a lead, the bridge verifies `.omh/runs/<run>/draft.md` exists with the matching digest, records `state: launching`, `worktree`, and `approved_digest` in `status.md`, then records `lead` once started, waits for `lead.json` to name the exact `pane` address and canonical `root` worktree path, writes the approval drop file (only if `.omh/runs/<run>/draft.md` still exists with the matching digest), and transitions the run to `approved`. On replay from `launching`, the bridge recovers an existing live lead via backend labels rather than starting another. If the run already has a live execution lead in `approved`/`running`/`alert` state:
  - if the intent's `digest` differs from `approved_digest`, the bridge logs and rejects the intent;
  - if the `digest` matches, the bridge logs `duplicate approve ignored`, starts no second lead, and does not re-drop the approval file.
- `cancel` takes an optional `run`; without it, every run in the batch is cancelled and the triage lead is closed.

Intents may carry extra frontmatter fields; the bridge ignores them. The weftline scribe plugin adds `requester_session` (the weftline session that filed the intent), and the trigger plugin reads it from a batch's triage intent to route bridge reports back to that conversation.

### Intent deduplication and ordering

The bridge records each processed intent's normalized uppercase ULID in `status.md` under `processed_intents` (a sorted set). Because processed IDs are tracked individually rather than by a single max cursor, out-of-order ULIDs (e.g. from clock skew or concurrent producers) are all processed without skipping.

To keep `status.md` bounded, the bridge prunes a contiguous oldest prefix of `processed_intents` whenever entries are more than 7 days older than the newest processed ULID (or when the set exceeds 512 entries), folding the highest pruned ULID into `intent_cursor`. Before advancing `intent_cursor`, the bridge lists the batch's `intent/` keys and stops pruning before the smallest unprocessed valid ULID so pending older intents are never skipped. On load, `intent_cursor` is validated and normalized to uppercase; any invalid legacy value (such as `README`) is dropped with a warning so the batch is rescanned. Any ULID in `processed_intents` or `<= intent_cursor` is skipped as already processed.

Trailing batch log append failures are logged as warnings and do not cause an intent to be re-executed.

## `covers:` and coverage

The triage draft must state which requests it covers on a line in the draft body, after the `# Title` (not in YAML frontmatter, because oh-my-herdr shows the first line as the title):

```markdown
# Add pagination to orders

covers: req-1, req-2

...plan body...
```

`covers: [req-1, req-2]` is also accepted, and `covers: []` or `covers:` means no requests. The key is case-insensitive and the first `covers:` line in the draft wins (the bridge scans the raw draft text).

`coverage.md` lists every request from `status.md` with one of these statuses:

| Status | Meaning |
| --- | --- |
| `draft` | Exactly one draft covers it (detail is the run ID) |
| `deferred`, `rejected` | Not covered by a draft, but marked in `status.md` `decisions` as `{state: deferred|rejected, reason?}` (detail is the reason) |
| `uncovered` | Covered by 0 drafts and no decision |
| `duplicate` | Covered by more than one draft (detail lists the runs) |
| `conflict(...)` | Covered by draft(s) and also marked deferred/rejected |

When there are any errors (uncovered, duplicate, conflict, or a draft naming an unknown request), the frontmatter is `ok: false` and `## Errors` lists them; otherwise `ok: true`. The bridge preserves the markdown body of `status.md` when updating its frontmatter, so a client can set `decisions` by reading `status.md`, editing the frontmatter, and writing it back with `If-Match`.

`status.md` frontmatter fields:

- `triage_lead` — address of the batch's triage lead (`hc:<address>` or a herdr pane ID), cleared when closed.
- `intent_cursor` — pruned watermark ULID; any intent ULID `<= intent_cursor` was already processed and pruned from `processed_intents`.
- `processed_intents` — sorted set of recently processed intent ULIDs (normalized uppercase) above `intent_cursor`.
- `requests` — request IDs from the latest triage intent.
- `decisions` — map of request ID to `{state: deferred|rejected, reason?}`.
- `runs` — map of run ID to `{state, wave?, last_event?, lead?, worktree?, at?, approved_digest?}`. `lead` is the run's execution lead only: the bridge sets it when it starts one, and the mirror takes it from the `session` of later lifecycle events, never from `draft` or `approval_rejected` (those come from the triage lead). States seen: `draft`, `queued`, `launching`, `approved`, `running`, `alert`, `finished`, `closed`, `cancelled`, `gone`, `approval_rejected`.

## Local `.omh/` files

- The bridge approves a run by writing `.omh/approvals/.<run>.tmp` and renaming it to `.omh/approvals/<run>`; this relies on oh-my-herdr 0.5.2 or later ignoring dotfiles in `approvals/`.
- oh-my-herdr writes files under `.omh/runs/<run>/` atomically (dotfile + rename); the bridge reads named files only (`draft.md`, `lead.json`, ...) and never lists a run directory, so temp `.<name>` files are never picked up.
- Leads may patch `draft.md` in place (`omh_status draft` with `edits`), so the mirrored digest is always computed from the current file, not taken from the event.
