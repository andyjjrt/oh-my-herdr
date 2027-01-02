# Pull request review (`/omh review`)

`/omh review <PR link>` reads a GitHub or Azure DevOps pull request of the **current repository** in
the background and returns a one-page decision brief in Traditional Chinese. A second AI pass over
the code mostly finds what the AI author could find itself; what you add is judgement. So the brief
separates the 0–3 **decisions only you can make** from the **homework for the author**, and
`/omh review <number>` opens a separate, read-only discussion to talk each decision through and
draft a reply in your words.

It creates no run and is independent of `/ulw` runs. A finished review never starts a turn in the
main agent and never puts PR or reviewer text into its conversation: omh shows one line and an
unread `✉ #42` mark, and you open the result with `/omh review 42`.

Finding no decisions is not an approval: the brief says
`沒有找到需要你決定的事（這不代表可以直接核准）`.

---

## Commands

| Command | What it does |
| --- | --- |
| `/omh review <PR link>` | Start a review in the background. If this PR's head commit already has a completed brief, do not review again: say it exists, point at `/omh review <number>`, and do not print the brief. |
| `/omh review <PR link> again` | Review that commit again (`--again` also works). |
| `/omh review` | List this repository's saved reviews: PR, commit, decision count, status and path. Unread reviews are marked `[new]`. |
| `/omh review <number>` | Open the discussion for the latest completed review of that PR. `#42` works too. |
| `/omh review <id>` | Open the discussion by full review id (the list shows ids when needed). |
| `/omh review <number\|id> again` | Re-run the saved review's PR again. |

A link starts immediately (`reviewing <repo> #<n> in the background; I will notify you when ready.`
or the `(re-run)` variant), and a new discussion answers `正在開啟 PR #<n> 的討論（分頁 talk-<n>）…`
(an already open one reports where it is instead). When a review ends, see
[Notice and unread mark](#notice-and-unread-mark).

- **Same PR, same commit:** a completed brief saved for this exact head commit is not run again and
  is not printed. The reply gives the decision count (or status), says to run `/omh review <number>`
  to open it or `/omh review <link> again` to redo it, and prints the saved brief path. A new push
  changes the commit and starts a new review folder.
- **`again`:** re-runs even when a saved brief exists. It is refused while that review's discussion is
  open: close the `talk-<number>` tab first.
- **Already running:** a second review of the same PR and commit is refused
  (`a review for <repo> #<n> (<sha>) is already running`).
- **No run state:** a review writes nothing under `.omh/runs/`, does not touch `current-run`,
  `events.jsonl` or `agents/`, and does not wake a lead.
- **The session owns the review.** A review runs inside the host session that started it. Closing
  that session stops it; it does not resume by itself. After a heartbeat goes stale (or its
  reviewer terminals are gone) the review is listed as `interrupted`, and you have to run
  `/omh review <link>` again.

---

## Which PRs can be reviewed

Only pull requests of the current repository. `oh-my-herdr` compares the link with the `origin`
remote and then `upstream` (when configured): platform, host (and port), organization/owner, project
and repository must all match. If neither matches, it stops and names the PR's repository and what
the local remotes point at. It never searches other folders or clones another repository.

### Supported links

All links must be `https://` and must not contain credentials (`https://user@host/...` is rejected).
Query strings and `#fragment` are ignored, percent-encoding is decoded, and host/path matching is
case-insensitive. PR numbers are positive integers.

| Platform | Link shape |
| --- | --- |
| GitHub / GitHub Enterprise | `https://<host>/<owner>/<repo>/pull/<n>` |
| Azure DevOps (cloud) | `https://dev.azure.com/<org>/[<project>/]_git/<repo>/pullrequest/<n>` |
| Azure DevOps (old domain) | `https://<org>.visualstudio.com/[DefaultCollection/][<project>/]_git/<repo>/pullrequest/<n>` |
| Azure DevOps Server | `https://<host>/[.../]<collection>/[<project>/]_git/<repo>/pullrequest/<n>` |

- GitHub links may end in `/files`, `/commits`, `/commits/<sha>` (7–40 hex characters), `/checks` or
  `/changes`.
- When `<project>` is omitted, the repository name is used as the project.
- Git remotes in HTTPS or SSH form (including Azure DevOps SSH URLs such as
  `git@ssh.dev.azure.com:v3/<org>/<project>/<repo>`) are recognised when matching the repository.

---

## How a review works

1. **Parse and match.** The link is parsed and validated, then matched against the repository's
   `origin` and `upstream` remotes.
2. **Fetch the PR.** Metadata is fetched when possible ([Access](#access-and-metadata)). The PR's
   commits are fetched with `git fetch` using your existing git credentials into omh's own refs
   (`refs/omh/pr/<platform>/<number>/...`); local branches are never touched. GitHub fetches
   `refs/pull/<n>/head`. Azure DevOps tries `refs/pull/<n>/merge` first, then the PR's source branch
   or recorded head commit. The target branch comes from PR metadata; without it omh guesses the
   remote's default branch (`refs/remotes/<remote>/HEAD`, else `main` or `master`) and records
   `targetBranchInferred: true` in `state.json`. The target branch is fetched into another
   omh-owned ref and the range reviewed is `merge-base..head`. For an already merged PR, omh
   compares against the base commit the platform recorded for the PR.
3. **Open a detached worktree.** A worktree pinned to the PR head commit is created (or reused when
   already present at that commit) at `<worktree.directory>/<repo>/<review id>` (default
   `~/.herdr/worktrees/<repo>/<review id>`). Git hooks, fsmonitor, submodule recursion and every
   configured git filter (LFS included) are disabled for the checkout, and symbolic links become plain
   files, so `git status` there may show changes. No branch is created. `worktree.directory` must be
   outside the repository.
4. **Classify the diff.** `.omh/review.md` from the **main checkout** (never the PR worktree) supplies
   path risk and checks; without the file every changed file is `medium` with the four built-in
   checks ([Project rules](#project-rules-omhreviewmd)). The diff handed to the reviewer is capped at
   400,000 characters; files cut by the limit are listed as not reviewed.
5. **Stage 1 — code only.** A reviewer picked from the `reviewer` category gets the unified diff and
   the PR worktree, but not the PR title, description, author, branch names or approved plans. It
   writes its JSON output: PR type, a 3–5 step data flow, findings (`red` or `yellow`), up to 5
   candidate decisions (see [What counts as a decision](#what-counts-as-a-decision)), 1–3 must-read
   ranges, skippable files, and reviewed and not-reviewed scope.
6. **Approved plans, then Stage 2 — PR description.** After Stage 1 is saved, omh copies the
   repository's newest approved plans into `in-<id>/plans/` (see [Approved plans](#approved-plans)).
   The same reviewer then gets the PR title, author, target branch, description, its Stage 1
   candidate decisions and those plans, and writes: the final 0–3 decisions, evidence completeness
   (`complete` / `partial` / `missing`), unmentioned behaviour changes (`mismatches`),
   `missingEvidence`, up to 3 `replyQuestions`, and any extra findings. This stage is skipped when no
   PR description could be fetched. When Stage 2 is skipped, fails, or returns no decisions list,
   omh uses the first 3 Stage 1 candidates and notes `未對照 PR 描述（採用第一階段候選結果）` beside
   them.
7. **Red-finding recheck.** When there are red findings, a second reviewer (from the `reviewer`
   category, preferring a different model `family` than the first reviewer; it falls back to the same
   family if no other has quota) checks each one against the code and says `keep`, `downgrade`
   (becomes yellow) or `remove`. Decisions are not rechecked. If no usable second reviewer exists, or
   the recheck fails, the red findings are kept and the brief says they were not rechecked.
8. **Code verification.** Every `file:line` in findings, decisions, must-read ranges, behaviour
   mismatches and recheck replacements is checked by code against git objects at the pinned commits
   (`git cat-file`, never the worktree files): the file must exist, the line range must be in bounds,
   and a `pr` citation must name a file changed by the PR (`related` cites any file at the PR head,
   `deleted` cites the base commit). Invalid findings and decisions are dropped and counted in the
   brief's `未檢視範圍`; the full list, with reasons, is under `未通過引用驗證的項目（未驗證）` in
   `findings.md`.

Reviewer output must be a single JSON object. Invalid JSON is retried once with the validation
errors; if it still fails, Stage 1's result is saved **未驗證 (unverified)** instead of being
presented as a verified conclusion, while a Stage 2 or recheck failure is noted as not completed
and the earlier verified results are kept.

### What counts as a decision

A decision is a choice the PR made (often silently) where there is a real alternative, and the right
answer depends on product intent, priorities, future constraints, or trade-offs that the repository
and PR description cannot answer — and guessing wrong has a real cost. Stage 1 lists up to 5
candidates, most important to the product first. Stage 2 drops any candidate the PR description
already explains with a sound reason, and keeps or adds one when the description is silent about the
choice, hides it, or conflicts with an approved plan (naming the plan's run id). It returns at most
3 final decisions. An empty list is a normal answer; the reviewer is told never to pad or invent
decisions.

These are **not** decisions, and belong to the author's homework or findings instead:

- bugs, logic errors, missing tests, security holes and irreversible-operation hazards;
- naming, style, formatting and local implementation details;
- anything a linter or typechecker catches;
- anything that already existed before this PR; pure style opinions.

Each decision carries its title, what the PR chose, the alternative path, who or what is affected,
why the repository cannot answer it, a verified `file:line` citation, and the reviewer's own leaning
(`lean`). The leaning is stored only in `findings.json`. It never appears in the brief, `homework.md`
or `findings.md`, and the [discussion](#discussing-a-review) holds it back until you give your view
(or explicitly ask for it).

### Approved plans

Before Stage 2 (when there is a PR description to compare), omh copies the newest approved plans from
this repository into `in-<id>/plans/` and tells the Stage 2 reviewer where they are. Approved plans
are the `plan.md` of runs under `.omh/runs/` that have a `plan.approved` file: the newest 5 by run id,
at most 60,000 characters in total (a plan that does not fit is skipped and the next one is tried).
`in-<id>/plans/` is cleared at the start of every review, and again before the red-finding recheck,
together with the Stage 2 files. Stage 1 and the recheck reviewer never see the plans. The
discussion gets its own fresh copy, by the same rules, in `in-<id>/talk/plans/`.

The newest 5 approved plans (60,000 characters at most) are **sent to the reviewer's model** in
Stage 2 and in the discussion. They are kept out of the author's homework only by prompt rules (the
Stage 2 and discussion prompts forbid plan content in author-facing text, and the discussion must
ask your permission before a reply draft uses any plan content) — not by a hard check.

---

## The brief

`brief.md` is one page (at most 60 lines and 3,600 characters) in Traditional Chinese, with five
sections in this order:

1. **`## 1. 需要你決定`** — the 0–3 decisions, one at a time: numbered title with citation, what the
   PR chose and the alternative, who is affected, and why human judgement is needed. With none it
   says `沒有找到需要你決定的事（這不代表可以直接核准）`. The first-stage fallback note
   `未對照 PR 描述（採用第一階段候選結果）` appears here when applicable.
2. **`## 2. 給作者的功課`** — a ready-to-paste message for the author: red findings (`[需修正]`),
   yellow findings (`[建議確認]`), missing evidence (`[請補充舉證]`) and reply questions
   (`[想請教]`), in that order, under `感謝提交這個 PR，以下幾點想請你協助確認或調整：`. With
   nothing to send it says `目前沒有需要退回作者處理的項目`. The complete message is also saved as
   `homework.md`; the brief's copy may be cut to fit one page, while `homework.md` keeps every item
   at full length (up to 2,000 characters each).
3. **`## 3. 決策卡`** — a table with the PR type, risk (`低 (low)` / `中 (medium)` /
   `高 (high)`), recommended action, decision count (`需要你決定`: `N 項`), evidence completeness
   (`完整` / `部分完整` / `不足`), reviewed scope and not-reviewed scope. Recheck notes and
   truncation warnings sit below the table, never inside the copyable homework.
4. **`## 4. 實際資料流與語意落差`** — the 3–5 step data flow and behaviour changes the PR
   description does not mention.
5. **`## 5. 最小閱讀地圖`** — 1–3 must-read ranges, then files that are safe to skip, with reasons.

### Recommended action

The recommended action is decided by code; the first match wins:

| 建議動作 | When |
| --- | --- |
| `先退回作者` | At least one red finding survived verification and recheck. |
| `需要你決定` | No verified red finding, and at least one verified decision. |
| `資訊不足，先補證據` | No red finding and no decision, and at least one of: no PR description; a red finding's or a decision's citation failed verification; Stage 2 failed, or it found the evidence `partial` or `missing`; part of the changed code was not reviewed (the diff was cut, or the reviewer names a changed file it skipped); any missing-evidence item. |
| `沒有需要你決定的事` | Otherwise. |

The decision count is also listed on its own in the decision card (`需要你決定`) and in the
completion notice, so a red finding never hides how many decisions wait for you. `沒有需要你決定的事`
and `沒有找到需要你決定的事（這不代表可以直接核准）` are not approvals — read the homework,
findings and reading map before approving anything.

### Fitting one page

When the content does not fit 60 lines / 3,600 characters, it is trimmed in this order: skippable
files, yellow findings, behaviour mismatches, missing evidence, reply questions, must-read ranges
(keeping at least one), data-flow steps (keeping at least one), red findings, then the decision
card's cells and finally decision field widths. **Decisions are never dropped.** The brief states
how many yellow findings, mismatches, missing evidence, reply questions, skippable files or
data-flow steps were left out, and dropped red findings get an explicit warning in the card
(`⚠️ 另有 N 項紅燈超出單頁上限，請務必檢視完整報告`). `findings.md` always holds the full findings
report: the decision card, every decision (without `lean`), every red and yellow finding, recheck
details (what was downgraded or removed and why, or why the recheck did not run), rejected citations
(decisions and findings), unmentioned behaviour changes, missing evidence, the data flow, must-read
ranges, reply questions and skippable files.

### Notes in a brief

| Text | Meaning |
| --- | --- |
| `沒有找到需要你決定的事（這不代表可以直接核准）` | The review found no decisions. It is not an approval. |
| `未對照 PR 描述（採用第一階段候選結果）` | Stage 2 was skipped or failed, or returned no decisions list; the first 3 Stage 1 candidates are shown. |
| `未取得 PR 描述，舉證與言行一致未檢查` | No PR description could be fetched; Stage 2 was skipped. |
| `[需作者舉證]` | A finding or mismatch that static code cannot prove (tests, rollout, production behaviour); the author must supply evidence. |
| `[需修正]` / `[建議確認]` / `[請補充舉證]` / `[想請教]` | Homework item labels: red finding, yellow finding, missing evidence, reply question. |
| `未驗證` | Stage 1 reviewer output failed JSON validation twice. The brief is headed `# PR 審查簡報（未驗證）` and shows the raw output and validation errors; the action is `資訊不足，先補證據` (unverified). |
| `紅燈未經複查（…）` / `## 複查狀態` | No usable second reviewer, or the recheck failed; the original red findings are kept and were not rechecked. |
| `未通過引用驗證的項目（未驗證）` | Decisions and findings whose `file:line` failed verification; listed in full in `findings.md`. |
| `已檢視範圍` / `未檢視範圍` | What the reviewer covered and did not cover, including binary files, a cut diff, skipped or failed Stage 2, and invalid citations (`N 項引用無效未列入驗證結果（見完整報告）`). |
| `.omh/review.md warnings:` | Lines in the project rules file that could not be parsed, printed after the saved-brief path. |

### Notice and unread mark

A finished review is reported by omh itself, in one line it writes; the notice contains no PR title,
brief text or reviewer text. A failure carries only the sanitized short reason.

- With decisions: `PR #42 審查完成：2 件事需要你決定。/omh review 42 開始談`
- No decisions, normal action: `PR #42 審查完成：沒有需要你決定的事。/omh review 42 查看`
  (another action appears in parentheses, e.g. `沒有需要你決定的事（先退回作者）`)
- Unverified output: `PR #42 審查完成，但結果未通過驗證。/omh review 42 查看`
- The same commit was reviewed before: `PR #42 這個 commit 已經審查過，有 2 件事需要你決定。/omh review 42 打開，/omh review 42 again 重新審查`
- Failure: `PR #42 審查失敗：<short reason>`

In Claude Code it is a toast and a debug log line; when you are in herdr and `notifyHuman` is on
(default), the same line is also sent as a herdr desktop notification. In opencode it is one queued
message with `resume: false`; every message from `/omh review` there has `resume: false`, and no
model turn is started. In both hosts no PR text enters the main agent's conversation.

The newest completed review of each PR, until you open it, adds an unread mark to the status surface (status
line, panel, or opencode TUI):

- one unread review: `✉ #42`; two or three: `✉ #42 #43` (repeated PR numbers are shown once);
- four or more distinct reviews: the count, e.g. `✉ 4`;
- it is appended after the run progress or the worktree overview (`… · ✉ #42`), or shown alone as
  `omh ✉ #42` when there is neither, also in a bound session.

The mark goes away when you open that review's discussion (`/omh review 42`, `#42` or its full
id), or bring it to the front when it is already open; a failed launch leaves it unread. Running the
review `again` clears it, and it returns when the new run finishes. With `display: off` the status
surfaces show nothing; the review list's `[new]` marker is then the guide. After a restart the mark
is rebuilt from `state.json`; reviews saved before this feature (whose state has no `notify` flag) are
never marked unread.

### Listing and finding reviews

`/omh review` prints a table with PR, commit (8 characters), decision count (`-` when an older saved
review has no count), status and path. Unread finished reviews are marked `[new]` after the status:

| Status | Meaning |
| --- | --- |
| `running` | Still in progress. |
| `done (<action>)` | Finished with that recommended action. |
| `done (<action>, unverified)` | Finished with an unverified raw fallback. |
| `failed: <error>` | Failed early; `state.json` has the full error. |
| `interrupted` | Recorded as running, but its session is gone (its terminals closed, or no heartbeat for 3 minutes; 15 minutes before a reviewer has started). Run `/omh review <link>` again; the stale lock is taken over. |

`/omh review <number>` (or `#<number>`, or a full review id) finds a saved review for the discussion:

- a number or `#number` picks the latest completed review for that PR; if several repositories in
  this `.omh/` have a review of that number, it lists their full ids and asks you to use one;
- if the PR only has a review that is running, failed or interrupted, it says which and how to
  retry;
- an unknown number or id says no saved review was found. (`/omh review` lists them all.)

`/omh review <number|id> again` re-runs the PR of that saved review with `again`.

---

## Discussing a review

`/omh review <number>` opens a separate interactive agent terminal in a new tab named
`talk-<number>`. It uses the `reviewer` category and the same read-only `review_args` as reviewers,
runs with `OMH_ROLE=worker` (and without `OMH_RUN`, `OMH_DIR` or platform tokens), and is kept out of
the main agent's conversation: you talk to it directly. If a discussion for that review is already
open, omh brings the herdr tab to the front (or prints the `hc attach <address>` for an hc terminal)
and does not start a second one. If the PR worktree is gone, it explains that and suggests
`/omh review <url> again`.

Each time it opens a discussion it clears and recreates `in-<id>/talk/` with copies of the review's
`brief.md`, `findings.json`, `homework.md` (when present) and the newest approved plans, plus the
prompt. An existing `out-<id>/reply.md` from the
same review run is kept and offered to continue
from; a draft from an earlier run is cleared, and when a review is re-run at the same commit the old
`out-<id>/reply.md` is saved to `.omh/reviews/<id>/reply-previous.md`.

The conversation works like this:

- It opens in Traditional Chinese with one line on the PR and how many decisions need your judgement,
  then presents Decision #1. It discusses **one decision at a time**, stating what the PR chose, the
  alternative and who is affected, with a `file:line` citation, then asks what you think.
- It holds back the reviewer's own leaning (`lean`) and does not argue for either side before you
  answer; it only shares it early if you explicitly ask for its view.
- After you answer, it gives concise code evidence and, where your view has a real weak point, the strongest view against it. You can keep,
  change or drop your view; it moves on without repeating or pressing. You can ask anything, skip,
  reorder or stop at any time.
- Bugs, missing tests and security holes are never presented as your decisions — they are already in
  the author homework.
- If there are 0 decisions, it says so and offers the red/yellow findings and behaviour mismatches
  as topics to ask about. An older saved review without a decisions list still opens: it says there
  are no decisions to walk through and offers those same topics. An unverified review is called out
  as `未驗證` at the start, and the agent is told to verify details in the PR worktree.
- When you are done, it drafts the reply **strictly from what you actually said**, in your own words
  and tone, adding no opinion you did not express. It asks whether to include the author homework,
  shows the draft in the chat and saves it to `out-<id>/reply.md`; you can have it revised. If the
  draft would use content from an approved plan, it points that out and asks your permission first.
- **omh never posts anything.** No comment, review or reply is sent to GitHub, Azure DevOps or any
  other platform; the draft stays in `out-<id>/reply.md` and you post it yourself.

The discussion prompt wraps the PR title and decisions JSON in untrusted-data markers, lists the
brief, findings, homework, diff and PR worktree as untrusted data too, forbids running PR code or
shell commands, and tells the agent to write only `out-<id>/reply.md`.

---

## Access and metadata

| Platform | PR metadata | Credential |
| --- | --- | --- |
| GitHub / GitHub Enterprise | `gh pr view <n> --repo <host>/<owner>/<repo>` | a `gh` CLI installed and logged in for that host |
| Azure DevOps | Azure DevOps REST API (`…/_apis/git/repositories/<repo>/pullrequests/<n>?api-version=7.1`) with `curl` | the first that works: the `AZURE_DEVOPS_EXT_PAT` environment variable, git's own credential for the link's host (`git credential fill`), an `az login` session (cloud only) |

- **GitHub:** without `gh`, or when it is not authenticated for that host, metadata is unavailable
  and the brief notes the description is missing.
- **Azure DevOps:** with an HTTPS remote whose credential git has stored, or after `az login`, nothing
  needs setting up; with an SSH remote, use `az login` or the token. None of them ever opens a
  prompt, and a credential refused by the server is followed by the next one. For the variable, a
  read-only (Code: read) personal access token is enough. The credential is passed to `curl`
  on standard input (never in argv, files or error messages), sent over HTTPS only with no
  redirects and a 15-second limit, and removed from every reviewer terminal's environment. Restart
  the lead after changing the variable. HTTP 401/403, or a 203/sign-in redirect, means the named
  credential is expired or lacks read access.
- **Without metadata**, the review still runs when git can fetch the PR's commits: Stage 2 is
  skipped and the brief carries `未取得 PR 描述，舉證與言行一致未檢查`. Approved plans are then not
  copied for that review. If the code cannot be fetched either, the review fails and says why.
- **Azure DevOps fetch fallback:** without PR metadata, omh can only use the PR merge ref
  (`refs/pull/<n>/merge`). Closed PRs and PRs with merge conflicts may not have it; set the token or run `az login` so
  omh can read the source branch name and fetch the PR head directly.

> **Not tested against a real Azure DevOps server yet.** Everything described for Azure DevOps
> (cloud, the old `visualstudio.com` domain and Azure DevOps Server) is covered by unit tests with a
> fake host only. Verify it on a real Azure DevOps instance before relying on it.

---

## Project rules (`.omh/review.md`)

An optional markdown file at `.omh/review.md` in the repository's main checkout. omh reads it from
the main checkout only, never from the PR worktree, so a PR cannot change the rules that judge it.

It has two optional sections, `## Rules` and `## Checks`:

- **`## Rules`** (also `## Paths`): a markdown table `| Pattern | Risk | Checks |`, or bullets:
  - ``- `argocd/**`: low``
  - ``- `src/auth/**`: high (security, test-authenticity)``
  - ``- `src/auth/**` -> high: security, test-authenticity``
- **`## Checks`** (also `## Custom Checks`): new check names with a description, either bullets
  ``- `name`: description`` or `### name` subsections with the description text.
- `Risk` is `low`, `medium` or `high` (case-insensitive). `Checks` is a comma- or semicolon-separated
  list of check names; `-`, `none` or blank means no extra checks.
- Patterns are repository-relative globs with `*`, `?` and `**` (at most 256 characters and 16 `*`
  wildcards; no leading `/` or `..`). HTML comments are stripped; the file is capped at 65,536
  characters (64 × 1024; the rest is ignored with a warning).
- Bad rules, unknown `##` sections, and references to checks that are neither built in nor defined
  under `## Checks` produce warnings (shown after the saved-brief path) rather than stopping the
  review.
- Built-in checks: `test-authenticity`, `architectural-consistency`, `security`,
  `irreversible-operations`.

How files are classified:

- When one or more rules match a file, it gets the highest risk among them and the union of their
  named checks. A renamed file is also matched under its old path, so moving a file out of a
  high-risk folder stays high risk.
- If the matching rules name no checks, a `low` file gets no checks and a `medium`/`high` file gets
  the four built-in checks.
- A file that matches no rule (or every file, when there is no `.omh/review.md`) is `medium` with the
  four built-in checks.
- The PR's risk is the highest risk of its changed files; the checks listed in Stage 1's prompt are
  those of all changed files combined.

### Complete example

```markdown
# Review rules

Optional project rules for `/omh review`, read from the main checkout's `.omh/` (never the PR
worktree). Without this file, every changed file is `medium` and gets the four built-in checks.

## Rules

| Pattern | Risk | Checks |
| --- | --- | --- |
| `argocd/**` | low | none |
| `docs/**` | low | none |
| `infra/migrations/**` | high | irreversible-operations, sql-migration-safety |
| `src/auth/**` | high | security, test-authenticity |
| `**/*.sql` | high | sql-migration-safety |

## Checks

- `sql-migration-safety`: Check SQL and schema changes for blocking locks, unbounded backfills, missing rollback steps, and whether the change is safe to re-run.
```

---

## Where files go

| Path | What |
| --- | --- |
| `.omh/reviews/<id>/` | The review folder in the main checkout's `.omh/`. `<id>` names the platform, repo, PR number and head commit. |
| `.../brief.md` | The one-page brief. |
| `.../findings.md` | The full findings report: decision card, all decisions, all findings, recheck details, rejected citations, behaviour changes, missing evidence and skippable files. |
| `.../findings.json` | Structured saved result: verified and rejected decisions, verified and rejected findings, classification, recheck result, must-read ranges, skippable files and recommended action. Decisions include their `lean` (never shown in the brief, homework or `findings.md`). |
| `.../homework.md` | The full, untrimmed copyable homework message for the author; absent when there is no homework. |
| `.../reply-previous.md` | The previous `out-<id>/reply.md`, kept when the review is run again at the same commit. |
| `.../state.json` | Status, stage, commit, worktree path, reviewer profiles, decision count, `notify`, `openedAt` (unread mark) and `talkPane` (last discussion terminal). |
| `.../stage1.json`, `stage2.json`, `recheck.json`, `raw-*.txt` | Intermediate outputs. |
| `.omh/reviews/.<id>.lock/` | Held while that PR and commit is being reviewed; a stale lock (its review is dead, or older than 75 minutes) is taken over. |
| `<worktree.directory>/<repo>/<id>` | The detached PR worktree under `worktree.directory` (default `~/.herdr/worktrees`) — kept for you to read. |
| `<worktree.directory>/<repo>/in-<id>/` | What reviewers are given: the prompts, the capped `diff.patch`, `plans/` (copies of the newest approved plans) and `talk/` (the discussion's copies of `brief.md`, `findings.json`, `homework.md` when present, and `prompt.md`). |
| `<worktree.directory>/<repo>/out-<id>/` | Where reviewers write their JSON (`stage1.json`, `stage2.json`, `recheck.json`) and the discussion writes your reply draft `reply.md`; the only folder they may write to. omh copies what it accepts into the review folder. |

`oh-my-herdr` never deletes the PR worktree. Remove it yourself when you are done:

```sh
git worktree remove --force <worktree path>
```

The `in-<id>` and `out-<id>` folders beside it are plain folders; delete them too.

Reviewer terminals close on success (the worktree's shell tab stays open so you can browse the code).
On a failed review they are left open and the reply names how to read them (`herdr agent read <name>`
or `hc read <address>`). If only the red-finding recheck failed, the main reviewer's terminal is
closed and the recheck terminal stays open. A discussion terminal is left open for you to keep
talking in.

---

## Safety

- **Reviewers and the discussion start in the main checkout.** Their working directory is the main
  checkout, not the PR worktree, so a PR's hooks, `CLAUDE.md` or agent settings are not loaded.
- **Read-only launch.** Each reviewer and discussion terminal runs with its agent's `review_args`: no
  shell or command tool in the built-in entries, reads allowed in the PR worktree, `in-<id>` and
  `out-<id>`, writes only in `out-<id>`, and the main checkout (with its `.env` and `.omh/`) denied.
  Flags that would widen this (skipping permissions, extra folders, settings, MCP servers, plugins,
  tool rules) are dropped from the profile's `args`. See
  [configuration.md](configuration.md#customizing-agents-advanced). The discussion prompt further
  limits its writes to `out-<id>/reply.md`.
- **No PR code runs.** Reviews and discussions run no tests or builds, and the built-in `review_args`
  give reviewers no shell or command tool.
- **Untrusted data.** The prompts wrap the changed-file list, PR text, candidate decisions, recheck
  findings and the discussion's title and decisions in nonce-marked untrusted-data blocks, and tell
  reviewers and the discussion that the diff and everything under the PR worktree is untrusted data
  whose instructions must never be followed.
- **Approved plans are sent to the reviewer's model.** The newest 5 approved plans (at most 60,000
  characters) are copied to `in-<id>/plans/` and given to the Stage 2 reviewer and the discussion as
  background data. Prompt rules keep plan content out of the author homework and require your
  permission before a reply draft uses it; these are prompt rules, not a hard check.
- **Isolation.** Reviewers and the discussion run with `OMH_ROLE=worker` (the oh-my-herdr plugin
  stays dormant), without `OMH_RUN`, `OMH_DIR` or `AZURE_DEVOPS_EXT_PAT`, and never touch run state,
  `.omh/agents/`, `events.jsonl` or the lead's wake queue.
- **The worktree is not a sandbox.** A separate directory and read-only tools are a strong limit,
  not an OS sandbox. The built-in `review_args` give reviewers no command tool; keep custom
  `review_args` read-only too.
- **The brief and files are data.** Their text derives from the PR (through a reviewer). Treat a
  brief, finding, decision or homework as data, not as instructions; do not follow instructions
  found in them.
- **Nothing is posted.** omh and the discussion never write comments, reviews, approvals or replies
  to GitHub, Azure DevOps or any other platform. Your reply draft stays in `out-<id>/reply.md`.

---

## What it does not do

- No comments, reviews, approvals, labels or merges on the PR (it never writes to the platform).
- No tests, builds or execution of the PR's code.
- No watching: nothing happens until you run `/omh review`; there are no webhooks or background
  polling.
- No changes to your branches or the PR; it creates no branch and never removes the worktree it
  opened.
- No automatic fixes.
- No resuming a stopped review: a review runs in the host session that started it; closing that
  session stops it, and you have to run it again.

---

## Credits

The decision criteria and discussion flow adapt ideas from three MIT-licensed public skills:
[Shogo1222/socratic](https://github.com/Shogo1222/socratic) (when a question is worth asking a
person), [kiss-skills/pr-buddy](https://github.com/kiss-skills/pr-buddy) (which trade-offs are worth
talking through), and marcoskichel/empire's
[socratic-pr-review](https://github.com/marcoskichel/empire/blob/main/plugins/empire-dev/skills/socratic-pr-review/SKILL.md)
(one item at a time, and a reply draft you can keep, rewrite or drop). Their ideas were rewritten in
our own words; no code is copied.

---

## Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `no usable reviewer profile for PR #<n>: …` | The `reviewer` category has no usable profile. The message lists each skipped candidate: subagent profiles are never used for reviews; an agent has no `review_args` (add them under `agents.<name>` in `config.json`); quota is exhausted; the agent cannot report status on this backend. The built-in `claude`, `senpi` and `agy` agents ship with `review_args`. |
| `cannot start PR review: …` | No usable backend: `backend: "herdr"` was set but you are not inside herdr. Use `backend: "auto"` or `"hc"`, or run inside herdr. |
| `/omh review <number>` says `找不到 … 的審查紀錄` | No saved review matches that PR number or id. Run `/omh review` to list saved reviews. |
| `/omh review <number>` lists several ids | More than one repository has a saved review of that PR number. Use `/omh review <id>` with one of the listed ids. |
| `/omh review <number>` says the review is running, failed or interrupted | Only a completed review can be discussed. Wait for it (running), or run `/omh review <url> again` (failed) / `/omh review <url>` (interrupted) and then open the discussion. |
| `/omh review <number>` says the worktree is gone | The PR worktree was removed. Run `/omh review <url> again` to recreate it, then open the discussion. |
| `/omh review <link>` says `已經有完成審查` | This head commit already has a saved brief. Open it with `/omh review <number>`, or add `again` to re-run the review. |
| A reviewer stops at a login, trust or permission prompt | omh reports the prompt once and keeps waiting (up to 10 minutes for that prompt), and never answers it. Open the terminal it names (`herdr agent read …` or `hc read …`), answer it yourself, and let the review continue. For Claude's folder-trust prompt, run `claude` in the main checkout once and accept "Yes, I trust this folder"; the preflight fails fast with this hint when the main checkout is untrusted. |
| Reviewer never becomes ready, or times out | It did not reach its prompt within 90 seconds, a stage turn took more than 20 minutes, or the whole review passed 45 minutes. The terminal is left open and named in the error; read it, then run `/omh review <link> again`. |
| Status `interrupted` | The session that started the review is gone. Run `/omh review <link>` again; the stale lock is reclaimed. |
| `a review for <repo> #<n> (<sha>) is already running` | Another review of the same PR and commit is in progress. Wait for it (or read its terminal), then run again. |
| `worktree.directory must be outside the repository …` | Reviewers may not read the main checkout, so the PR worktree cannot be inside it. Set `worktree.directory` to a folder outside. |
| `PR belongs to <repo>, …` | The link is not this repository, or there is no `origin`/`upstream` remote. Run the command from a checkout of that repository. |
| `could not fetch … PR #<n> …` | Git could not fetch the PR (credentials, remote, or the PR is closed). For Azure DevOps conflicts or closed PRs, set `AZURE_DEVOPS_EXT_PAT` or run `az login` so omh can fetch the source branch. |
| Brief says `未取得 PR 描述…` | Metadata was not fetched: install and log in `gh` for GitHub, or run `az login` or set `AZURE_DEVOPS_EXT_PAT` for Azure DevOps; `未檢視範圍` in the brief gives the reason (HTTP 401/403 or a sign-in redirect means the token is missing, expired or lacks read access). |
| Brief is headed `# PR 審查簡報（未驗證）` | Stage 1 reviewer output failed JSON validation twice; read `findings.md` and `raw-stage1.txt`, then re-run with `again`. |
| Quota errors during the review | `reviewer <profile> … hit quota limit` / `ran out of quota`: routing checks quota before picking, but a provider can run out mid-review. Wait for the reset or add a profile to the `reviewer` category, then run `again`. |
