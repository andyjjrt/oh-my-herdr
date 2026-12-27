// Worktree-run overview status line (T6): formatting, counts, dead lead alert, close/removed
// worktree drop-out, main-checkout exclusion, bound/unbound coexistence, no-op write suppression,
// status.json compatibility, and omh-wave CLI output from main checkout and worktree.

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Paths } from '../files'
import type { ProcessRunResult } from '../host'
import type { OmhStatusFile } from '../plan'
import { overviewLine, overviewSegments } from '../progress'
import { refreshOverview, refreshRun, rt } from '../runtime'
import { fakeHost, type FakeHost, type FakeProcess } from '../testing/fake-host'

const ok = (stdout = ''): ProcessRunResult => ({ exitCode: 0, stdout, stderr: '' })
const err = (stderr = '', exitCode = 1): ProcessRunResult => ({ exitCode, stdout: '', stderr })

const OMH_WAVE = resolve(import.meta.dir, '../../claudecode/statusline/omh-wave')

function makeEnv(opts: {
  files?: Map<string, string>
  dirs?: string[]
  root?: string
  omh?: string
  boundRun?: string | null
  leadPane?: string | null
  worktrees?: string[]
  livePanes?: Record<string, boolean>
  now?: number | (() => number)
}) {
  const saved = {
    $: rt.$,
    paths: rt.paths,
    cfg: rt.cfg,
    overview: rt.overview,
    worktreeCache: rt.worktreeCache,
    paneSeen: rt.paneSeen,
  }
  const root = opts.root ?? '/repo'
  const omh = opts.omh ?? '/repo/.omh'
  const files = opts.files ?? new Map<string, string>()
  const livePanes = opts.livePanes ?? {}

  const proc: FakeProcess = argv => {
    if (argv[0] === 'git' && argv[3] === 'worktree' && argv[4] === 'list') {
      const blocks = [`worktree /repo\nHEAD aaa\nbranch refs/heads/main`, ...(opts.worktrees ?? [])]
      return ok(blocks.join('\n\n') + '\n')
    }
    if (argv[0] === 'hc' && argv[1] === 'get') {
      const addr = argv[argv.length - 1]!
      const pane = `hc:${addr}`
      const alive = livePanes[pane] ?? false
      return alive
        ? ok(JSON.stringify({ address: addr, state: 'live', status: { state: 'working' }, labels: {} }))
        : ok(JSON.stringify({ address: addr, state: 'finished', status: null, labels: {} }))
    }
    return undefined
  }

  const $: FakeHost = fakeHost({
    files,
    lead: { pane: opts.leadPane ?? 'hc:t0', session: null },
    process: proc,
    ...(opts.now !== undefined && { now: opts.now }),
  })
  for (const d of opts.dirs ?? []) $.dirs.set(d, 1)

  rt.$ = $
  rt.cfg = null
  rt.paths = new Paths(root, omh, opts.boundRun ?? null)
  rt.overview = null
  rt.worktreeCache = null
  rt.paneSeen = new Map()

  return {
    $,
    files,
    omh,
    root,
    statusJson: () => {
      const raw = files.get(`${omh}/status.json`)
      return raw ? (JSON.parse(raw) as OmhStatusFile) : null
    },
    restore: () => Object.assign(rt, saved),
  }
}

describe('overviewLine & overviewSegments', () => {
  test('formats non-zero parts with two spaces after ⚠ and omits zeros', () => {
    expect(overviewLine({ running: 2, done: 1, alerts: 1, draft: true })).toBe('omh 2 running · 1 done · ⚠  1 · ✎ draft')
    expect(overviewLine({ running: 1, done: 0, alerts: 0, draft: false })).toBe('omh 1 running')
    expect(overviewLine({ running: 0, done: 2, alerts: 0, draft: false })).toBe('omh 2 done')
    expect(overviewLine({ running: 0, done: 0, alerts: 0, draft: true })).toBe('omh ✎ draft')
    expect(overviewLine({ running: 0, done: 0, alerts: 0, draft: false })).toBeNull()
    expect(overviewSegments(null)).toBeNull()
  })
})

describe('overview in runtime & status.json', () => {
  test('counts running (including approved without waves), done, alerts (task alert + dead lead), and own draft; ignores main-checkout and old drafts', async () => {
    const files = new Map<string, string>()
    const omh = '/repo/.omh'
    const worktrees = [
      'worktree /wt/repo/r-run\nHEAD 111\nbranch refs/heads/omh/r-run',
      'worktree /wt/repo/r-approved\nHEAD 222\nbranch refs/heads/omh/r-approved',
      'worktree /wt/repo/r-dead\nHEAD 333\nbranch refs/heads/omh/r-dead',
      'worktree /wt/repo/r-done\nHEAD 444\nbranch refs/heads/omh/r-done',
      'worktree /wt/repo/r-done-gone\nHEAD 555\nbranch refs/heads/omh/r-done-gone',
      'worktree /wt/repo/r-closed\nHEAD 666\nbranch refs/heads/omh/r-closed',
    ]

    // 1. Running worktree run with 1 task alert
    files.set(`${omh}/runs/r-run/lead.json`, JSON.stringify({ pane: 'hc:t1', root: '/wt/repo/r-run' }))
    files.set(
      `${omh}/runs/r-run/status.json`,
      JSON.stringify({ version: 1, run: 'r-run', goal: 'Run 1', wave: 1, waves: 2, done: 1, total: 3, alerts: 1, wave_done: 1, wave_total: 2, line: '██░░░░ 1/3 ⚠  1', updated_at: '2026-12-27T00:00:00Z', stage: 'running' }),
    )

    // 2. Approved worktree run without waves yet (counts as running, live lead)
    files.set(`${omh}/runs/r-approved/lead.json`, JSON.stringify({ pane: 'hc:t2', root: '/wt/repo/r-approved' }))
    files.set(`${omh}/runs/r-approved/plan.md`, '# Approved\n')

    // 3. Running worktree run whose lead died (counts as running AND ⚠)
    files.set(`${omh}/runs/r-dead/lead.json`, JSON.stringify({ pane: 'hc:t3', root: '/wt/repo/r-dead' }))
    files.set(`${omh}/runs/r-dead/plan.md`, '# Dead lead\n')

    // 4. Finished worktree run whose worktree still exists on disk (counts as done)
    files.set(`${omh}/runs/r-done/lead.json`, JSON.stringify({ pane: 'hc:t4', root: '/wt/repo/r-done' }))
    files.set(`${omh}/runs/r-done/plan.md`, '# Done\n')
    files.set(`${omh}/runs/r-done/finished.json`, '{}')

    // 5. Finished worktree run whose worktree was removed from disk (must NOT count)
    files.set(`${omh}/runs/r-done-gone/lead.json`, JSON.stringify({ pane: 'hc:t5', root: '/wt/repo/r-done-gone' }))
    files.set(`${omh}/runs/r-done-gone/plan.md`, '# Removed wt\n')
    files.set(`${omh}/runs/r-done-gone/finished.json`, '{}')

    // 6. Closed worktree run (must NOT count)
    files.set(`${omh}/runs/r-closed/lead.json`, JSON.stringify({ pane: 'hc:t6', root: '/wt/repo/r-closed' }))
    files.set(`${omh}/runs/r-closed/plan.md`, '# Closed\n')
    files.set(`${omh}/runs/r-closed/finished.json`, '{}')
    files.set(`${omh}/runs/r-closed/closed.json`, '{}')

    // 7. Old main-checkout finished & running runs (must NOT count in overview)
    files.set(`${omh}/runs/r-main/lead.json`, JSON.stringify({ pane: 'hc:t7', root: '/repo' }))
    files.set(`${omh}/runs/r-main/plan.md`, '# Main\n')
    files.set(`${omh}/runs/r-main/finished.json`, '{}')

    // 8. Old stray draft (not current-run) -> must NOT count as draft
    files.set(`${omh}/runs/r-old-draft/draft.md`, '# Old\n')

    // 9. This unbound session's own open draft -> counts as ✎ draft
    files.set(`${omh}/runs/r-my-draft/draft.md`, '# Mine\n')
    files.set(`${omh}/current-run`, 'r-my-draft\n')

    const env = makeEnv({
      files,
      dirs: ['/wt/repo/r-done'], // only r-done exists on disk; r-done-gone does not
      worktrees,
      livePanes: { 'hc:t1': true, 'hc:t2': true, 'hc:t3': false },
    })
    try {
      await refreshRun()
      expect(rt.overview).toEqual({ running: 3, done: 1, alerts: 2, draft: true })
      const st = env.statusJson()!
      expect(st.version).toBe(1)
      expect(st.overview).toEqual({ running: 3, done: 1, alerts: 2, draft: true })
      expect(st.line).toBe('omh 3 running · 1 done · ⚠  2 · ✎ draft')
      // Existing status.json fields remain intact
      expect(typeof st.updated_at).toBe('string')
      expect(typeof st.done).toBe('number')
      expect(typeof st.total).toBe('number')
      expect(Array.isArray(st.runs)).toBe(true)
      const deadRow = st.runs!.find(r => r.id === 'r-dead')!
      expect(deadRow.lead_live).toBe(false)
      expect(deadRow.alerts).toBe(0)
      const alertRow = st.runs!.find(r => r.id === 'r-run')!
      expect(alertRow.alerts).toBe(1)
      expect(alertRow.lead_live).toBe(true)
    } finally {
      env.restore()
    }
  })

  test('bound lead refresh preserves unbound overview.draft and keeps its own runs/<run>/status.json', async () => {
    const files = new Map<string, string>()
    const omh = '/repo/.omh'
    const worktrees = ['worktree /wt/repo/r1\nHEAD 111\nbranch refs/heads/omh/r1']
    files.set(`${omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t1', root: '/wt/repo/r1' }))
    files.set(`${omh}/runs/r1/plan.md`, '# R1\n')
    // Unbound session wrote overview with draft: true
    files.set(
      `${omh}/status.json`,
      JSON.stringify({
        version: 1,
        run: '',
        goal: '',
        wave: 0,
        waves: 0,
        done: 0,
        total: 0,
        alerts: 0,
        wave_done: 0,
        wave_total: 0,
        line: 'omh 1 running · ✎ draft',
        updated_at: '2026-12-27T00:00:00Z',
        overview: { running: 1, done: 0, alerts: 0, draft: true },
        runs: [],
      }),
    )

    const env = makeEnv({
      files,
      root: '/wt/repo/r1',
      omh,
      boundRun: 'r1',
      leadPane: 'hc:t1',
      worktrees,
      livePanes: { 'hc:t1': true },
    })
    try {
      await refreshRun()
      // Bound session does not display overview itself
      expect(rt.overview).toBeNull()
      // Bound session preserved draft: true in .omh/status.json
      const st = env.statusJson()!
      expect(st.overview?.draft).toBe(true)
      expect(st.line).toBe('omh 1 running · ✎ draft')
      // And wrote its own runs/r1/status.json
      expect(files.has(`${omh}/runs/r1/status.json`)).toBe(true)
    } finally {
      env.restore()
    }
  })

  test('no status.json write and no subprocesses on idle poll when nothing changed', async () => {
    let now = 1_000
    const files = new Map<string, string>()
    const omh = '/repo/.omh'
    files.set(`${omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t1', root: '/wt/repo/r1' }))
    files.set(`${omh}/runs/r1/plan.md`, '# R1\n')

    const env = makeEnv({
      files,
      worktrees: ['worktree /wt/repo/r1\nHEAD 111\nbranch refs/heads/omh/r1'],
      livePanes: { 'hc:t1': true },
      now: () => now,
    })
    try {
      await refreshRun()
      const firstUpdatedAt = env.statusJson()!.updated_at
      const callsBefore = env.$.calls.length

      // 7 s later: caches are warm (30 s TTL) and nothing changed -> no write, no git/hc calls!
      now += 7_000
      const changed = await refreshOverview()
      expect(changed).toBe(false)
      expect(env.statusJson()!.updated_at).toBe(firstUpdatedAt)
      expect(env.$.calls.length).toBe(callsBefore)
    } finally {
      env.restore()
    }
  })
})

describe('omh-wave CLI', () => {
  test('prints worktree progress from a worktree, and overview from main checkout (unless a run is led in main)', () => {
    const base = mkdtempSync(join(tmpdir(), 'omh-wave-test-'))
    const repo = join(base, 'repo')
    const wt = join(base, 'wt-r1')
    mkdirSync(repo)
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(['git', '-C', repo, ...args], { stdout: 'pipe', stderr: 'pipe' })
      if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString()}`)
    }
    const wave = (dir: string, ...flags: string[]) => {
      const r = Bun.spawnSync(['sh', OMH_WAVE, ...flags, dir], { stdout: 'pipe', stderr: 'pipe' })
      expect(r.exitCode).toBe(0)
      return r.stdout.toString().trim()
    }

    try {
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.com')
      git('config', 'user.name', 'Test')
      writeFileSync(join(repo, 'a.txt'), 'a\n')
      git('add', '.')
      git('commit', '-m', 'init')
      git('worktree', 'add', '-b', 'omh/r1', wt, 'HEAD')

      const realRepo = realpathSync(repo)
      const realWt = realpathSync(wt)
      const omh = join(realRepo, '.omh')
      mkdirSync(join(omh, 'runs', 'r1'), { recursive: true })
      writeFileSync(join(omh, 'runs', 'r1', 'lead.json'), JSON.stringify({ pane: 'hc:t1', root: realWt }))
      writeFileSync(
        join(omh, 'runs', 'r1', 'status.json'),
        JSON.stringify({ version: 1, run: 'r1', goal: 'WT', wave: 1, waves: 2, done: 2, total: 5, alerts: 1, wave_done: 1, wave_total: 2, line: '██░░░░ 2/5 ⚠  1', updated_at: '2026-12-27T00:00:00Z', stage: 'running' }),
      )
      writeFileSync(
        join(omh, 'status.json'),
        JSON.stringify({
          version: 1,
          run: '',
          goal: '',
          wave: 0,
          waves: 0,
          done: 0,
          total: 0,
          alerts: 0,
          wave_done: 0,
          wave_total: 0,
          line: 'omh 1 running · ⚠  1',
          updated_at: '2026-12-27T00:00:00Z',
          overview: { running: 1, done: 0, alerts: 1, draft: false },
          runs: [{ id: 'r1', goal: 'WT', done: 2, total: 5, state: 'running', alerts: 1, lead_live: true }],
        }),
      )

      // From worktree: prints that run's progress
      expect(wave(realWt)).toBe('██░░░░ 2/5 ⚠  1')
      // From main checkout: prints overview
      expect(wave(realRepo)).toBe('omh 1 running · ⚠  1')

      // If a run IS led in the main checkout: prints that run's progress as today
      mkdirSync(join(omh, 'runs', 'r-main'), { recursive: true })
      writeFileSync(join(omh, 'runs', 'r-main', 'lead.json'), JSON.stringify({ pane: 'hc:t2', root: realRepo }))
      writeFileSync(
        join(omh, 'runs', 'r-main', 'status.json'),
        JSON.stringify({ version: 1, run: 'r-main', goal: 'Main', wave: 1, waves: 1, done: 1, total: 2, alerts: 0, wave_done: 1, wave_total: 2, line: '███░░░ 1/2', updated_at: '2026-12-27T00:00:00Z', stage: 'running' }),
      )
      expect(wave(realRepo)).toBe('███░░░ 1/2')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
