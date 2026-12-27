// GENERATED FILE - do not edit; source: /core/worktree.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// Git worktree creation and lead-session launch primitives, host-neutral (Engine only).
// Used to open a linked worktree for a run and start an independent lead session inside it
// on either the hc or herdr backend. Never deletes, resets, prunes or forces git state (clean.ts removes).

import type { Engine, EnvName } from './host'
import { agentStatus, readScreen, type BackendKind } from './backend'
import { expandHome } from './config'
import { hcPane, hcRun, hcSend, isHcPane, leadTabId, PASS_ENV, spaceId } from './hc'
import { herdr, HerdrError, openTab, openWorktree, runInPane, shellQuote } from './herdr'

const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const LEAD_PASS_ENV: readonly EnvName[] = [...PASS_ENV, 'OMH_DIR', 'OMH_CONFIG']
const WORKTREE_ADD_TIMEOUT_MS = 600_000
const DEFAULT_SETUP_TIMEOUT_MS = 600_000
const DEFAULT_WAIT_TIMEOUT_MS = 90_000
const DEFAULT_BLOCKED_TIMEOUT_MS = 600_000
const DEFAULT_POLL_MS = 1_000

const trimSlash = (p: string): string => {
  const out = p.replace(/\/+$/, '')
  return out === '' && p.startsWith('/') ? '/' : out
}

const basename = (p: string): string => {
  const s = trimSlash(p)
  if (s === '' || s === '/') return s
  const i = s.lastIndexOf('/')
  return i === -1 ? s : s.slice(i + 1)
}

const dirname = (p: string): string => {
  const s = trimSlash(p)
  if (s === '' || s === '/') return s
  const i = s.lastIndexOf('/')
  if (i === -1) return '.'
  return i === 0 ? '/' : s.slice(0, i)
}

/** Whether a run id is safe as a single path segment and git branch leaf (`omh/<run>`). Pure. */
export function isSafeRunId(run: string): boolean {
  if (!SAFE_RUN_ID.test(run)) return false
  if (run.includes('..') || run.endsWith('.') || run.endsWith('.lock')) return false
  return true
}

/**
 * Main repository name from `git rev-parse --path-format=absolute --git-common-dir`. Pure.
 * Handles standard `.git`, bare-hub `.bare`, and `<name>.git` / `<name>` bare common dirs.
 */
export function repoNameFromCommonDir(commonDir: string): string | null {
  const trimmed = trimSlash(commonDir.trim())
  if (!trimmed || trimmed === '/') return null
  const base = basename(trimmed)
  if (base === '.git' || base === '.bare') {
    const parent = dirname(trimmed)
    const name = basename(parent)
    return name && name !== '/' && name !== '.' && name !== '..' ? name : null
  }
  const stripped = base.endsWith('.git') && base.length > 4 ? base.slice(0, -4) : base
  return stripped && stripped !== '.' && stripped !== '..' ? stripped : null
}

/**
 * Target worktree path (`<directory>/<repoName>/<run>`) and branch (`omh/<run>`). Pure.
 * Rejects run ids or repo names that could escape the directory.
 */
export function worktreeTarget(opts: {
  directory: string
  repoName: string
  run: string
}): { path: string; branch: string } | { error: string } {
  if (!isSafeRunId(opts.run)) {
    return { error: `invalid run id '${opts.run}': must be a single safe path/branch segment` }
  }
  const repo = opts.repoName.trim()
  if (!repo || repo === '.' || repo === '..' || /[/\\\0]/.test(repo)) {
    return { error: `invalid repository name '${opts.repoName}'` }
  }
  const dir = trimSlash(opts.directory.trim())
  if (!dir) return { error: 'worktree directory is empty' }
  return {
    path: `${dir === '/' ? '' : dir}/${repo}/${opts.run}`,
    branch: `omh/${opts.run}`,
  }
}

/** The repo's main checkout (or bare repo) for any checkout of it; `root` itself when git does not say. */
export async function mainCheckout($: Engine, root: string): Promise<string> {
  const res = await $.process.run(['git', '-C', root, 'worktree', 'list', '--porcelain'], { timeoutMs: 15_000 }).catch(() => null)
  return res !== null && res.exitCode === 0 ? (parseWorktreeList(res.stdout)[0]?.path ?? root) : root
}

/** Resolve the main repository name for `root` via git's common dir, or null outside git. */
export async function repoName($: Engine, root: string): Promise<string | null> {
  const res = await $.process.run(
    ['git', '-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    { timeoutMs: 10_000 },
  )
  if (res.exitCode !== 0) return null
  return repoNameFromCommonDir(res.stdout)
}

// ------------------------------------------------------------------ trackedChanges

export type TrackedChanges = {
  /** Tracked files with staged or unstaged changes. */
  tracked: string[]
  /** Untracked (non-ignored) files. */
  untracked: string[]
  hasUntracked: boolean
}

/** Parse `git status --porcelain=v1 -z` output. Pure. */
export function parsePorcelainZ(output: string): TrackedChanges {
  const tracked: string[] = []
  const untracked: string[] = []
  const parts = output.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!
    if (entry.length < 4) continue
    const x = entry[0]!
    const y = entry[1]!
    const file = entry.slice(3)
    if (x === '?' && y === '?') {
      untracked.push(file)
    } else if (x === '!' && y === '!') {
      continue
    } else {
      tracked.push(file)
      // With -z, rename/copy entries carry an extra NUL-terminated original path.
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++
    }
  }
  return { tracked, untracked, hasUntracked: untracked.length > 0 }
}

/** Uncommitted changes in tracked files (staged or unstaged), and whether untracked files exist. */
export async function trackedChanges($: Engine, root: string): Promise<TrackedChanges> {
  const res = await $.process.run(['git', '-C', root, 'status', '--porcelain=v1', '-z'], { timeoutMs: 15_000 })
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `git status failed (exit ${res.exitCode})`)
  }
  return parsePorcelainZ(res.stdout)
}

// ------------------------------------------------------------------ ensureWorktree

export type WorktreeEntry = {
  path: string
  head: string | null
  /** Short branch name (without `refs/heads/`), or null when detached/bare. */
  branch: string | null
  bare: boolean
  detached: boolean
  prunable: boolean
}

/** Parse `git worktree list --porcelain`. Pure. */
export function parseWorktreeList(output: string): WorktreeEntry[] {
  const out: WorktreeEntry[] = []
  let cur: WorktreeEntry | null = null
  const flush = () => {
    if (cur !== null) out.push(cur)
    cur = null
  }
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trimEnd()
    if (line === '') {
      flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      flush()
      cur = { path: line.slice('worktree '.length), head: null, branch: null, bare: false, detached: false, prunable: false }
    } else if (cur !== null) {
      if (line.startsWith('HEAD ')) cur.head = line.slice('HEAD '.length)
      else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length)
        cur.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      } else if (line === 'bare') cur.bare = true
      else if (line === 'detached') cur.detached = true
      else if (line === 'prunable' || line.startsWith('prunable ')) cur.prunable = true
    }
  }
  flush()
  return out
}

/** Resolve symlinks (including ancestor symlinks like macOS `/tmp` -> `/private/tmp`), falling back to normalized input. */
async function realPath($: Engine, path: string): Promise<string> {
  const res = await $.process
    .run(['python3', '-c', 'import os,sys; print(os.path.realpath(sys.argv[1]))', path], { timeoutMs: 5_000 })
    .catch(() => null)
  const resolved = res?.exitCode === 0 ? res.stdout.trim() : ''
  return trimSlash(resolved || path)
}

async function expandDirectory($: Engine, dir: string): Promise<{ path: string } | { error: string }> {
  if (dir !== '~' && !dir.startsWith('~/')) return { path: expandHome(dir, '') }
  const home = await $.env.get('HOME')
  if (!home) return { error: `cannot expand '${dir}': HOME is not set` }
  return { path: expandHome(dir, home) }
}

/**
 * If a linked worktree for `run` already exists at `<directory>/<repo>/<run>` on branch `omh/<run>`,
 * return its real path and branch; otherwise null.
 */
export async function existingWorktree(
  $: Engine,
  opts: { root: string; directory: string; run: string },
): Promise<{ path: string; branch: string } | null> {
  if (!isSafeRunId(opts.run)) return null
  const name = await repoName($, opts.root)
  if (name === null) return null
  const expanded = await expandDirectory($, opts.directory.trim())
  if ('error' in expanded) return null
  const target = worktreeTarget({ directory: expanded.path, repoName: name, run: opts.run })
  if ('error' in target) return null
  const listRes = await $.process.run(['git', '-C', opts.root, 'worktree', 'list', '--porcelain'], { timeoutMs: 15_000 }).catch(() => null)
  if (listRes === null || listRes.exitCode !== 0) return null
  const targetReal = await realPath($, target.path)
  for (const entry of parseWorktreeList(listRes.stdout)) {
    if (entry.prunable || entry.bare || entry.branch !== target.branch) continue
    const real = await realPath($, entry.path)
    if (real === targetReal) return { path: real, branch: target.branch }
  }
  return null
}

/**
 * If `checkoutPath` is a linked git worktree of the repo `root` is a checkout of (`root` itself
 * included), return its path and branch; otherwise null.
 */
export async function linkedWorktreeOf(
  $: Engine,
  root: string,
  checkoutPath: string,
): Promise<{ path: string; branch: string | null } | null> {
  const listRes = await $.process.run(['git', '-C', root, 'worktree', 'list', '--porcelain'], { timeoutMs: 15_000 }).catch(() => null)
  if (listRes === null || listRes.exitCode !== 0) return null
  const entries = parseWorktreeList(listRes.stdout)
  if (entries.length < 2) return null
  const targetReal = await realPath($, checkoutPath)
  // Entry 0 in `git worktree list --porcelain` is the main working tree; 1..n are linked worktrees.
  for (const entry of entries.slice(1)) {
    if (entry.bare) continue
    const real = await realPath($, entry.path)
    if (real === targetReal) return { path: real, branch: entry.branch }
  }
  return null
}

export type EnsureWorktreeResult = { path: string; branch: string; created: boolean } | { error: string }

/**
 * Create or reuse the linked git worktree for `run` at `<directory>/<repo>/<run>` on branch `omh/<run>`.
 * Base is HEAD of `root`. Never deletes, resets, prunes or forces anything.
 */
export async function ensureWorktree(
  $: Engine,
  opts: { root: string; directory: string; run: string },
): Promise<EnsureWorktreeResult> {
  if (!isSafeRunId(opts.run)) {
    return { error: `invalid run id '${opts.run}': must be a single safe path/branch segment` }
  }
  const name = await repoName($, opts.root)
  if (name === null) return { error: `'${opts.root}' is not a git repository` }

  const expanded = await expandDirectory($, opts.directory.trim())
  if ('error' in expanded) return expanded
  const target = worktreeTarget({ directory: expanded.path, repoName: name, run: opts.run })
  if ('error' in target) return target

  const listRes = await $.process.run(['git', '-C', opts.root, 'worktree', 'list', '--porcelain'], { timeoutMs: 15_000 })
  if (listRes.exitCode !== 0) {
    return { error: `git worktree list failed: ${listRes.stderr.trim() || `exit ${listRes.exitCode}`}` }
  }
  const entries = parseWorktreeList(listRes.stdout)
  const targetReal = await realPath($, target.path)
  const resolved = await Promise.all(entries.map(async e => ({ entry: e, real: await realPath($, e.path) })))

  // 1. Exact path already registered as a worktree.
  const byPath = resolved.find(e => e.real === targetReal)
  if (byPath) {
    if (byPath.entry.prunable || byPath.entry.bare) {
      return { error: `worktree at ${target.path} is ${byPath.entry.bare ? 'bare' : 'prunable/missing'} and cannot be reused` }
    }
    if (byPath.entry.branch !== target.branch) {
      const actual = byPath.entry.branch ? `branch '${byPath.entry.branch}'` : 'detached HEAD'
      return { error: `worktree at ${target.path} is on ${actual}, expected '${target.branch}'` }
    }
    return { path: byPath.real, branch: target.branch, created: false }
  }

  // 2. Branch already checked out at a different path.
  const byBranch = resolved.find(e => e.entry.branch === target.branch)
  if (byBranch) {
    return { error: `branch '${target.branch}' is already checked out at ${byBranch.entry.path}` }
  }

  // 3. Target path exists on disk but is not that worktree.
  if ((await $.fs.exists(target.path)) || (targetReal !== target.path && (await $.fs.exists(targetReal)))) {
    return { error: `path already exists and is not a worktree for '${target.branch}': ${target.path}` }
  }

  // 4. Attach if the branch already exists without a worktree; otherwise create from HEAD.
  const ref = await $.process.run(
    ['git', '-C', opts.root, 'show-ref', '--verify', '--quiet', `refs/heads/${target.branch}`],
    { timeoutMs: 10_000 },
  )
  const addArgs =
    ref.exitCode === 0
      ? ['git', '-C', opts.root, 'worktree', 'add', target.path, target.branch]
      : ['git', '-C', opts.root, 'worktree', 'add', '-b', target.branch, target.path, 'HEAD']
  const addRes = await $.process.run(addArgs, { timeoutMs: WORKTREE_ADD_TIMEOUT_MS })
  if (addRes.exitCode !== 0) {
    return { error: `git worktree add failed: ${addRes.stderr.trim() || addRes.stdout.trim() || `exit ${addRes.exitCode}`}` }
  }
  return { path: await realPath($, target.path), branch: target.branch, created: true }
}

export type EnsureCommitWorktreeResult = { path: string; commit: string; created: boolean } | { error: string }

const COMMIT_SHA = /^[0-9a-fA-F]{40}$/

/**
 * Create or reuse a detached-HEAD git worktree at `<directory>/<repo>/<name>` pinned to `commit`.
 * Never creates a branch, never runs hooks/filters/submodules/fsmonitor, and never deletes or resets.
 */
export async function ensureCommitWorktree(
  $: Engine,
  opts: { root: string; directory: string; name: string; commit: string },
): Promise<EnsureCommitWorktreeResult> {
  if (!isSafeRunId(opts.name)) {
    return { error: `invalid review worktree name '${opts.name}': must be a single safe path segment` }
  }
  const commit = opts.commit.trim().toLowerCase()
  if (!COMMIT_SHA.test(commit)) {
    return { error: `invalid commit SHA '${opts.commit}'` }
  }
  const name = await repoName($, opts.root)
  if (name === null) return { error: `'${opts.root}' is not a git repository` }

  const expanded = await expandDirectory($, opts.directory.trim())
  if ('error' in expanded) return expanded
  const target = worktreeTarget({ directory: expanded.path, repoName: name, run: opts.name })
  if ('error' in target) return target

  const listRes = await $.process.run(['git', '-C', opts.root, 'worktree', 'list', '--porcelain'], { timeoutMs: 15_000 })
  if (listRes.exitCode !== 0) {
    return { error: `git worktree list failed: ${listRes.stderr.trim() || `exit ${listRes.exitCode}`}` }
  }
  const entries = parseWorktreeList(listRes.stdout)
  const targetReal = await realPath($, target.path)
  const resolved = await Promise.all(entries.map(async e => ({ entry: e, real: await realPath($, e.path) })))

  const byPath = resolved.find(e => e.real === targetReal)
  if (byPath) {
    if (byPath.entry.prunable || byPath.entry.bare) {
      return { error: `worktree at ${target.path} is ${byPath.entry.bare ? 'bare' : 'prunable/missing'} and cannot be reused` }
    }
    if (byPath.entry.detached && byPath.entry.head?.toLowerCase() === commit) {
      return { path: byPath.real, commit, created: false }
    }
    const actual = byPath.entry.branch ? `branch '${byPath.entry.branch}'` : `detached HEAD ${byPath.entry.head ?? 'unknown'}`
    return { error: `worktree at ${target.path} is on ${actual}, expected detached ${commit}` }
  }

  if ((await $.fs.exists(target.path)) || (targetReal !== target.path && (await $.fs.exists(targetReal)))) {
    return { error: `path already exists and is not a worktree for ${commit}: ${target.path}` }
  }

  // Checking out untrusted files must not run anything: no hooks, fsmonitor or submodules, and no filter the user has
  // configured (the PR's own .gitattributes picks which files go through one). Links become plain files, so none leads out.
  const filterRes = await $.process.run(['git', '-C', opts.root, 'config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(smudge|process|required)$'], { timeoutMs: 15_000 })
  if (filterRes.exitCode > 1) {
    return { error: `could not read the configured git filters: ${filterRes.stderr.trim() || `exit ${filterRes.exitCode}`}` }
  }
  const filters = new Set(['filter.lfs', ...filterRes.stdout.split('\0').filter(Boolean).map(k => k.slice(0, k.lastIndexOf('.')))])
  const odd = [...filters].find(f => f.includes('=')) // `-c key=value` cannot name it
  if (odd !== undefined) return { error: `cannot turn off the git filter '${odd}' for an untrusted checkout` }
  const addRes = await $.process.run(
    [
      'git',
      '-C',
      opts.root,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'submodule.recurse=false',
      '-c',
      'core.symlinks=false',
      ...[...filters].flatMap(f => ['-c', `${f}.smudge=`, '-c', `${f}.process=`, '-c', `${f}.required=false`]),
      'worktree',
      'add',
      '--detach',
      '--',
      target.path,
      commit,
    ],
    { timeoutMs: WORKTREE_ADD_TIMEOUT_MS },
  )
  if (addRes.exitCode !== 0) {
    return { error: `git worktree add --detach failed: ${addRes.stderr.trim() || addRes.stdout.trim() || `exit ${addRes.exitCode}`}` }
  }
  return { path: await realPath($, target.path), commit, created: true }
}

// ------------------------------------------------------------------ runSetup

export type SetupResult = { ok: true } | { ok: false; error: string }

function tailOutput(text: string, maxLines = 20, maxChars = 2000): string {
  const lines = text.split(/\r?\n/)
  const tail = lines.slice(-maxLines).join('\n')
  return tail.length > maxChars ? tail.slice(-maxChars) : tail
}

/** Run the user's configured worktree setup shell command with `cwd = path`. */
export async function runSetup(
  $: Engine,
  opts: { path: string; command: string; timeoutMs?: number },
): Promise<SetupResult> {
  const res = await $.process.run(['sh', '-c', opts.command], {
    cwd: opts.path,
    timeoutMs: opts.timeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS,
  })
  if (res.exitCode === 0) return { ok: true }
  const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n')
  const tail = combined ? tailOutput(combined) : ''
  return {
    ok: false,
    error: tail
      ? `worktree setup failed (exit ${res.exitCode}):\n${tail}`
      : `worktree setup failed (exit ${res.exitCode})`,
  }
}

// ------------------------------------------------------------------ startLead

export type StartLeadOpts = {
  kind: BackendKind
  run: string
  /** Worktree directory where the new lead runs. */
  cwd: string
  /** Lead program and arguments (e.g. `['claude']` or `['opencode']`). */
  command: readonly string[]
  /** Main repository checkout for `herdr worktree open --cwd`. Defaults to `cwd`. */
  repoRoot?: string
  /** Optional workspace/tab label on herdr (defaults to `run`). */
  label?: string
  /** Absolute `.omh` path handed to the new lead as `OMH_DIR` (overrides any env `OMH_DIR`). */
  omhDir?: string
}

/** Build the non-secret environment passed to a new lead session (never includes `OMH_ROLE`). */
async function leadEnv($: Engine, run: string, omhDir?: string): Promise<Record<string, string>> {
  const env: Record<string, string> = {}
  for (const k of LEAD_PASS_ENV) {
    const v = await $.env.get(k)
    if (v) env[k] = v
  }
  if (omhDir) env.OMH_DIR = omhDir
  env.OMH_RUN = run
  return env
}

/**
 * Start a new LEAD session in `cwd` bound to `run`, on `hc` or `herdr`, without stealing focus.
 * Returns `{ pane }` in `lead.json`'s format (`hc:<address>` on hc, pane id on herdr).
 */
export async function startLead($: Engine, opts: StartLeadOpts): Promise<{ pane: string }> {
  if (opts.command.length === 0) throw new Error('lead command is empty')
  const env = await leadEnv($, opts.run, opts.omhDir)

  if (opts.kind === 'hc') {
    const keyPath = trimSlash(opts.cwd)
    const labels: Record<string, string> = {
      'herdr.space': spaceId(keyPath),
      'herdr.tab': leadTabId(keyPath),
      'omh.lead': opts.run,
    }
    const address = await hcRun($, {
      name: `lead-${opts.run}`,
      cwd: opts.cwd,
      argv: [...opts.command],
      env,
      unset: ['OMH_ROLE'],
      labels,
      notify: false,
    })
    return { pane: hcPane(address) }
  }

  const label = opts.label ?? opts.run
  const opened = await openWorktree($, {
    cwd: opts.repoRoot ?? opts.cwd,
    path: opts.cwd,
    label,
  })
  const pane = opened.alreadyOpen
    ? (await openTab($, { workspace: opened.workspace, label, cwd: opts.cwd })).pane
    : opened.pane
  const line = [
    `cd ${shellQuote(opts.cwd)} && env -u OMH_ROLE`,
    ...Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`),
    ...opts.command.map(shellQuote),
  ].join(' ')
  await runInPane($, pane, line)
  return { pane }
}

/** Send a wake prompt directly to a lead terminal/pane (used when relaunching an already-approved plan). */
export async function sendLeadPrompt($: Engine, pane: string, text: string): Promise<void> {
  if (isHcPane(pane)) return hcSend($, pane, text)
  for (let i = 1; ; i++) {
    try {
      await herdr($, ['agent', 'prompt', pane, text])
      return
    } catch (err) {
      // herdr takes a moment to recognise an agent that has only just started.
      const early = err instanceof HerdrError && (err.code === 'agent_not_ready' || err.code === 'agent_not_found')
      if (!early || i >= 10) throw err
      await $.process.run(['sleep', '2'], { timeoutMs: 7_000 }).catch(() => undefined)
    }
  }
}

/** Prompt this lead through its own terminal, for a host that has no session to address yet. */
export async function promptOwnTerminal($: Engine, text: string): Promise<void> {
  if ($.lead.pane === null) throw new Error('this lead runs in no herdr pane or hc terminal')
  await sendLeadPrompt($, $.lead.pane, text)
}

// ------------------------------------------------------------------ waitForLead

export type LeadRecord = { pane: string | null; root?: string }

export type WaitForLeadOpts = {
  run: string
  pane: string
  root: string
  timeoutMs?: number
  /** When `onBlocked` is set, how long to keep waiting after a prompt is first seen (default 10 min). */
  blockedTimeoutMs?: number
  pollMs?: number
  readLead: (run: string) => Promise<LeadRecord | null>
  /**
   * Optional callback fired once when the lead stops at a prompt (`blocked`). When supplied,
   * `waitForLead` leaves the terminal open and keeps waiting up to `blockedTimeoutMs` instead of
   * returning early.
   */
  onBlocked?: (info: { pane: string; screen: string }) => void | Promise<void>
  /** Optional sleep hook for tests; defaults to a host `sleep` process call. */
  sleep?: (ms: number) => Promise<void>
}

export type WaitForLeadResult =
  | { ok: true }
  | { ok: false; status: 'gone' | 'blocked' | 'timeout'; reason: string; screen: string }

/**
 * Poll until `lead.json` names `pane` and `root`, returning early if the terminal ends or
 * stops at a prompt (trust or login dialog) unless `onBlocked` is provided to keep waiting.
 */
export async function waitForLead($: Engine, opts: WaitForLeadOpts): Promise<WaitForLeadResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS
  const blockedTimeoutMs = opts.blockedTimeoutMs ?? DEFAULT_BLOCKED_TIMEOUT_MS
  const pollMs = Math.max(1, opts.pollMs ?? DEFAULT_POLL_MS)
  const expectedRoot = await realPath($, opts.root)
  const expectedTrimmed = trimSlash(opts.root)
  const start = await $.clock.now()
  let deadline = start + timeoutMs
  let maxPolls = Math.max(1, Math.ceil(timeoutMs / pollMs))
  let notifiedBlocked = false
  const sleep =
    opts.sleep ??
    (async (ms: number) => {
      await $.process.run(['sleep', String(Math.max(0.05, ms / 1000))], { timeoutMs: ms + 5_000 }).catch(() => undefined)
    })

  const matches = async (): Promise<boolean> => {
    const lead = await opts.readLead(opts.run)
    if (lead === null || lead.pane !== opts.pane || typeof lead.root !== 'string') return false
    if (trimSlash(lead.root) === expectedTrimmed) return true
    return (await realPath($, lead.root)) === expectedRoot
  }

  for (let i = 0; i < maxPolls; i++) {
    if (await matches()) return { ok: true }
    const st = await agentStatus($, opts.pane).catch(() => 'unknown')
    if (st === 'gone') {
      return {
        ok: false,
        status: 'gone',
        reason: `lead terminal ${opts.pane} ended before binding to ${opts.run}`,
        screen: await readScreen($, opts.pane, 40).catch(() => ''),
      }
    }
    if (st === 'blocked') {
      if (!opts.onBlocked) {
        return {
          ok: false,
          status: 'blocked',
          reason: `lead ${opts.pane} stopped at a prompt during startup (trust folder or login dialog?)`,
          screen: await readScreen($, opts.pane, 40).catch(() => ''),
        }
      }
      if (!notifiedBlocked) {
        notifiedBlocked = true
        const screen = await readScreen($, opts.pane, 40).catch(() => '')
        await opts.onBlocked({ pane: opts.pane, screen })
        const now = await $.clock.now()
        deadline = Math.max(deadline, now + blockedTimeoutMs)
        maxPolls = Math.max(maxPolls, i + 1 + Math.ceil(blockedTimeoutMs / pollMs))
      }
    }
    if ((await $.clock.now()) >= deadline) break
    await sleep(pollMs)
  }

  if (await matches()) return { ok: true }
  const waitedSec = Math.round(((await $.clock.now()) - start) / 1000) || Math.round(timeoutMs / 1000)
  return {
    ok: false,
    status: 'timeout',
    reason: `timed out after ${waitedSec}s waiting for lead ${opts.pane} to bind to ${opts.run}`,
    screen: await readScreen($, opts.pane, 40).catch(() => ''),
  }
}
