// Worktree approve flow (T3) and Herdr-mobile placement fallback, through core with the fake host.

import { describe, expect, test } from 'bun:test'

import { approveRun, closeRun, draftPlan, listRuns, parseApproveArgs, pollApprovals, status } from '../actions'
import { Paths } from '../files'
import { placement, spaceId, tabId } from '../hc'
import type { ProcessRunResult } from '../host'
import { draftDigest } from '../plan'
import { rt } from '../runtime'
import { claudeTrustProblem } from '../config'
import { linkedWorktreeOf, promptOwnTerminal, sendLeadPrompt } from '../worktree'
import { fakeHost, type FakeHost, type FakeProcess } from '../testing/fake-host'

const ok = (stdout = ''): ProcessRunResult => ({ exitCode: 0, stdout, stderr: '' })
const err = (stderr = '', exitCode = 1): ProcessRunResult => ({ exitCode, stdout: '', stderr })

const AGENTS = {
  claude: { launch: 'command', bin: 'claude', command: ['claude'], trust: 'claude-json' },
  opencode: { launch: 'command', bin: 'opencode', command: ['opencode'] },
}

const DEFAULT_CFG = {
  backend: 'hc',
  worktree: { on_approve: true, directory: '/wt', setup: null, lead_command: null },
  profiles: { p: { agent: 'claude', family: 'claude', args: [] } },
  categories: { deep: ['p'] },
}

type WorldOpts = {
  files?: Map<string, string>
  boundRun?: string | null
  root?: string
  omh?: string
  env?: Record<string, string>
  config?: Record<string, unknown>
  /** Override individual handlers in the fake process table. */
  gitStatus?: string
  isGit?: boolean
  worktrees?: string[] // extra porcelain blocks beyond main repo
  hcRunAddr?: string
  hcStatus?: () => { state: string; status: { state: string } | null }
  hcRead?: string
  setupResult?: ProcessRunResult | (() => ProcessRunResult)
  onHcRun?: (argv: readonly string[]) => void
  onHcSend?: (argv: readonly string[]) => void
  onHerdrPrompt?: (argv: readonly string[]) => void
  onClosePane?: (argv: readonly string[]) => void
  now?: number | (() => number)
}

function makeWorld(opts: WorldOpts = {}) {
  const saved = { $: rt.$, paths: rt.paths, cfg: rt.cfg, selfPane: rt.selfPane, selfTerminal: rt.selfTerminal }
  const root = opts.root ?? '/repo'
  const omh = opts.omh ?? '/repo/.omh'
  const files = opts.files ?? new Map<string, string>()
  const worktrees = opts.worktrees ?? []
  let nextAddr = 1

  const proc: FakeProcess = (argv, init) => {
    if (argv[0] === 'python3' && argv[2]?.includes('os.path.realpath')) return ok(argv[3]!)
    if (argv[0] === 'realpath') return ok(argv[argv.length - 1]!)
    if (argv[0] === 'git') {
      if (opts.isGit === false) return err('not a git repository', 128)
      const cmd = argv[3]
      if (cmd === 'rev-parse') return ok(`${root}/.git\n`)
      if (cmd === 'status') return ok(opts.gitStatus ?? '')
      if (cmd === 'worktree' && argv[4] === 'list') {
        const blocks = [`worktree ${root}\nHEAD aaa\nbranch refs/heads/main`, ...worktrees]
        return ok(blocks.join('\n\n') + '\n')
      }
      if (cmd === 'show-ref') return err('', 1)
      if (cmd === 'worktree' && argv[4] === 'add') {
        const isNew = argv[5] === '-b'
        const wtPath = isNew ? argv[7]! : argv[5]!
        const branch = isNew ? argv[6]! : argv[6]!
        worktrees.push(`worktree ${wtPath}\nHEAD aaa\nbranch refs/heads/${branch}`)
        return ok()
      }
    }
    if (argv[0] === 'sh' && argv[1] === '-c' && !String(argv[2] ?? '').includes('cat >>')) {
      return typeof opts.setupResult === 'function' ? opts.setupResult() : (opts.setupResult ?? ok())
    }
    if (argv[0] === 'hc') {
      if (argv[1] === 'run') {
        opts.onHcRun?.(argv)
        const addr = opts.hcRunAddr ?? `t${nextAddr++}`
        return ok(JSON.stringify({ address: addr }))
      }
      if (argv[1] === 'get') {
        const st = opts.hcStatus ? opts.hcStatus() : { state: 'live', status: { state: 'idle' } }
        return ok(JSON.stringify(st))
      }
      if (argv[1] === 'read') return ok(opts.hcRead ?? '')
      if (argv[1] === 'send') {
        opts.onHcSend?.(argv)
        return ok('{}')
      }
      if (argv[1] === 'kill' || argv[1] === 'rm') {
        opts.onClosePane?.(argv)
        return ok('{}')
      }
    }
    if (argv[0] === 'herdr') {
      if (argv[1] === 'agent' && argv[2] === 'prompt') {
        opts.onHerdrPrompt?.(argv)
        return ok('{}')
      }
    }
    return undefined
  }

  const $: FakeHost = fakeHost({
    files,
    assets: { agents: AGENTS, config: { ...DEFAULT_CFG, ...(opts.config ?? {}) } },
    env: { HOME: '/home/u', PATH: '/usr/bin', HC_TERMINAL_ID: 't0', ...(opts.env ?? {}) },
    lead: { pane: 'hc:t0', session: null },
    process: proc,
    ...(opts.now !== undefined && { now: opts.now }),
  })
  rt.$ = $
  rt.cfg = null
  rt.paths = new Paths(root, omh, opts.boundRun ?? null)
  rt.selfPane = null
  rt.selfTerminal = 't0'

  return {
    $,
    files,
    omh,
    root,
    restore: () => Object.assign(rt, saved),
  }
}

const seedDraft = (files: Map<string, string>, omh: string, run: string, md = '# Goal\n\nDetails\n') => {
  files.set(`${omh}/runs/${run}/draft.md`, md)
  files.set(`${omh}/current-run`, `${run}\n`)
}

describe('parseApproveArgs', () => {
  test('parses run id, here, and force in any order; force implies here', () => {
    expect(parseApproveArgs([])).toEqual({ here: false, force: false })
    expect(parseApproveArgs(['here'])).toEqual({ here: true, force: false })
    expect(parseApproveArgs(['r1', 'here'])).toEqual({ run: 'r1', here: true, force: false })
    expect(parseApproveArgs(['here', 'r1'])).toEqual({ run: 'r1', here: true, force: false })
    expect(parseApproveArgs(['r1', 'force'])).toEqual({ run: 'r1', here: true, force: true })
    expect(parseApproveArgs(['force', 'here', 'r1'])).toEqual({ run: 'r1', here: true, force: true })
  })
})

describe('approveRun: 5 routing cases', () => {
  test('case 1: session bound to this run approves in place', async () => {
    const w = makeWorld({ boundRun: 'r1' })
    try {
      seedDraft(w.files, w.omh, 'r1')
      const res = await approveRun('r1')
      expect(res.ok).toBe(true)
      expect(res.background).toBeUndefined()
      // A worktree lead is bound from its start: the first approval is not an "again".
      expect(res.wake).toContain('You lead run r1')
      expect(res.wake).not.toContain('again')
      // Approved but no plan.json yet: the lead must see its run, not "No run in progress".
      const shown = (await status()).text
      expect(shown).toContain('Approved, no waves yet')
      expect(shown).toContain(`${w.omh}/runs/r1/plan.md`)
      expect(shown).not.toContain('No run in progress')
      expect((await approveRun('r1')).wake).toContain('approved again')
      expect(w.files.has(`${w.omh}/runs/r1/plan.md`)).toBe(true)
    } finally {
      w.restore()
    }
  })

  test('case 2: here, force, or worktree.on_approve: false binds this session', async () => {
    const w1 = makeWorld()
    try {
      seedDraft(w1.files, w1.omh, 'r1')
      const res = await approveRun('r1', { here: true })
      expect(res.ok).toBe(true)
      expect(res.background).toBeUndefined()
      expect(res.text).toContain('this session now leads r1')
      expect(rt.paths?.boundRun).toBe('r1')
    } finally {
      w1.restore()
    }

    const w2 = makeWorld({ config: { worktree: { on_approve: false, directory: '/wt', setup: null, lead_command: null } } })
    try {
      seedDraft(w2.files, w2.omh, 'r2')
      const res = await approveRun('r2')
      expect(res.ok).toBe(true)
      expect(res.background).toBeUndefined()
      expect(rt.paths?.boundRun).toBe('r2')
    } finally {
      w2.restore()
    }
  })

  test('case 3: not a git repo or no usable backend falls back to this session with one-line reason', async () => {
    const w1 = makeWorld({ isGit: false })
    try {
      seedDraft(w1.files, w1.omh, 'r1')
      const res = await approveRun('r1')
      expect(res.ok).toBe(true)
      expect(res.background).toBeUndefined()
      expect(res.text).toContain('not a git repository')
      expect(rt.paths?.boundRun).toBe('r1')
    } finally {
      w1.restore()
    }

    const w2 = makeWorld({ config: { backend: 'herdr' } })
    try {
      seedDraft(w2.files, w2.omh, 'r1')
      const res = await approveRun('r1')
      expect(res.ok).toBe(true)
      expect(res.background).toBeUndefined()
      expect(res.text).toContain('approving in this session')
      expect(res.text).toContain('HERDR_ENV=1')
    } finally {
      w2.restore()
    }
  })

  test('case 4: another live lead with a draft drops approval; without a draft refuses naming the lead', async () => {
    const w = makeWorld()
    try {
      seedDraft(w.files, w.omh, 'r1', '# Revised\n')
      w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t9', root: '/wt/repo/r1' }))
      const drop = await approveRun('r1')
      expect(drop.ok).toBe(true)
      expect(drop.background).toBeUndefined()
      expect(drop.text).toContain('dropped approval')
      expect(drop.text).toContain('hc:t9')
      expect(w.files.get(`${w.omh}/approvals/r1`)?.trim()).toBe(draftDigest('# Revised\n'))
      expect(w.files.has(`${w.omh}/runs/r1/draft.md`)).toBe(true) // not approved by outer

      // No draft -> refused naming the lead
      w.files.delete(`${w.omh}/runs/r1/draft.md`)
      w.files.set(`${w.omh}/runs/r1/plan.md`, '# Plan\n')
      const refused = await approveRun('r1')
      expect(refused.ok).toBe(false)
      expect(refused.text).toContain('hc:t9')
    } finally {
      w.restore()
    }
  })
})

describe('approveRun: worktree handoff', () => {
  test('an approval dropped as a file for this session\'s own draft binds it here, as the contract says: no worktree, no lock left', async () => {
    let launched = false
    const w = makeWorld({ onHcRun: () => (launched = true) })
    try {
      const md = '# Feature one\n'
      seedDraft(w.files, w.omh, 'r1', md)
      w.files.set(`${w.omh}/approvals/r1`, `${draftDigest(md)}\n`)
      const [done] = await pollApprovals()
      expect(done?.wake).toContain('You now lead run r1')
      expect(rt.paths?.boundRun).toBe('r1')
      expect(w.files.get(`${w.omh}/runs/r1/plan.md`)).toBe(md)
      expect(launched).toBe(false)
      expect([...w.files.keys()].some(f => f.includes('.launch.lock'))).toBe(false)
    } finally {
      w.restore()
    }
  })

  test('happy path: opens worktree, passes absolute OMH_DIR, binds, drops approval, clears current-run, stays unbound', async () => {
    let hcRunArgv: readonly string[] = []
    const w = makeWorld({
      hcRunAddr: 't7',
      onHcRun: argv => {
        hcRunArgv = argv
        // Simulate the new lead writing lead.json on boot
        w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t7', root: '/wt/repo/r1' }))
      },
    })
    try {
      const md = '# Feature one\n'
      seedDraft(w.files, w.omh, 'r1', md)
      const res = await approveRun('r1', {
        sleep: async () => {
          // Simulate inner lead's pollApprovals approving the dropped file
          if (w.files.has(`${w.omh}/approvals/r1`)) {
            w.files.set(`${w.omh}/runs/r1/plan.approved`, `${draftDigest(md)}\n`)
          }
        },
      })
      expect(res.ok).toBe(true)
      expect(res.text).toContain('opening worktree for r1')
      expect(res.background).toBeDefined()
      // Outer session stays unbound and draft is still unapproved before background runs
      expect(rt.paths?.boundRun).toBeNull()
      expect(w.files.has(`${w.omh}/runs/r1/draft.md`)).toBe(true)

      const reports: string[] = []
      const done = await res.background!(m => reports.push(m))
      expect(done.ok).toBe(true)
      expect(done.text).toContain('/wt/repo/r1')
      expect(done.text).toContain('omh/r1')
      expect(hcRunArgv).toContain('OMH_DIR=/repo/.omh')
      expect(hcRunArgv).toContain('OMH_RUN=r1')
      expect(w.files.has(`${w.omh}/current-run`)).toBe(false)
      expect(rt.paths?.boundRun).toBeNull()
    } finally {
      w.restore()
    }
  })

  test('dirty checkout blocks with up to 10 tracked files; untracked only notes; existing worktree skips dirty check', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ` M file-${i + 1}.ts`).join('\0') + '\0'
    const w1 = makeWorld({ gitStatus: many })
    try {
      seedDraft(w1.files, w1.omh, 'r1')
      const res = await approveRun('r1')
      expect(res.ok).toBe(false)
      expect(res.text).toContain('file-1.ts')
      expect(res.text).toContain('file-10.ts')
      expect(res.text).toContain('2 more')
      expect(res.text).toContain('/omh approve r1 here')
    } finally {
      w1.restore()
    }

    // Untracked only -> allowed with a note
    const w2 = makeWorld({ gitStatus: '?? scratch.txt\0' })
    try {
      seedDraft(w2.files, w2.omh, 'r1')
      const res = await approveRun('r1', { waitTimeoutMs: 10, sleep: async () => {} })
      expect(res.ok).toBe(true)
      expect(res.text).toContain('untracked')
      await res.background!(() => {})
    } finally {
      w2.restore()
    }

    // Existing worktree -> dirty check skipped
    const w3 = makeWorld({
      gitStatus: ' M dirty.ts\0',
      worktrees: ['worktree /wt/repo/r1\nHEAD aaa\nbranch refs/heads/omh/r1'],
    })
    try {
      seedDraft(w3.files, w3.omh, 'r1')
      const res = await approveRun('r1', { waitTimeoutMs: 10, sleep: async () => {} })
      expect(res.ok).toBe(true)
      expect(res.text).toContain('reusing /wt/repo/r1')
      await res.background!(() => {})
    } finally {
      w3.restore()
    }
  })

  test('double approve is blocked by per-run lock and lock is released in finally', async () => {
    const w = makeWorld()
    try {
      seedDraft(w.files, w.omh, 'r1')
      const first = await approveRun('r1', { waitTimeoutMs: 10, sleep: async () => {} })
      expect(first.ok).toBe(true)
      // While first holds the lock, second approve is refused
      const second = await approveRun('r1')
      expect(second.ok).toBe(false)
      expect(second.text).toContain('already opening')
      // Once first finishes (even with failure), lock is released so a retry can proceed
      await first.background!(() => {})
      const third = await approveRun('r1', { waitTimeoutMs: 10, sleep: async () => {} })
      expect(third.ok).toBe(true)
      await third.background!(() => {})
    } finally {
      w.restore()
    }
  })

  test('draft changed during launch: does not drop approval file', async () => {
    const w = makeWorld({
      hcRunAddr: 't7',
      onHcRun: () => {
        w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t7', root: '/wt/repo/r1' }))
        // Draft changes while lead is booting
        w.files.set(`${w.omh}/runs/r1/draft.md`, '# Changed mid-flight\n')
      },
    })
    try {
      seedDraft(w.files, w.omh, 'r1', '# Original\n')
      const res = await approveRun('r1', { sleep: async () => {} })
      const done = await res.background!(() => {})
      expect(done.ok).toBe(false)
      expect(done.text).toContain('changed while opening')
      expect(w.files.has(`${w.omh}/approvals/r1`)).toBe(false)
    } finally {
      w.restore()
    }
  })

  test('blocked then bound: reports once, leaves terminal open, and succeeds once user answers prompt', async () => {
    let polls = 0
    let now = 0
    const closed: string[][] = []
    const w = makeWorld({
      now: () => now,
      hcRunAddr: 't7',
      hcStatus: () => ({ state: 'live', status: { state: polls < 3 ? 'blocked' : 'idle' } }),
      hcRead: 'Do you trust this folder?',
      onClosePane: argv => closed.push([...argv]),
    })
    try {
      const md = '# Blocked test\n'
      seedDraft(w.files, w.omh, 'r1', md)
      const res = await approveRun('r1', {
        waitTimeoutMs: 2_000,
        blockedTimeoutMs: 600_000,
        pollMs: 1_000,
        sleep: async ms => {
          now += ms
          polls++
          if (polls === 3) w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t7', root: '/wt/repo/r1' }))
          if (w.files.has(`${w.omh}/approvals/r1`)) w.files.set(`${w.omh}/runs/r1/plan.approved`, `${draftDigest(md)}\n`)
        },
      })
      const notices: string[] = []
      const done = await res.background!(m => notices.push(m))
      expect(done.ok).toBe(true)
      expect(notices).toHaveLength(1)
      expect(notices[0]).toContain('prompt')
      expect(closed).toHaveLength(0)
    } finally {
      w.restore()
    }
  })

  test('lead gone: closes pane, keeps worktree, reports path and how to retry', async () => {
    const closed: string[][] = []
    const w = makeWorld({
      hcRunAddr: 't7',
      hcStatus: () => ({ state: 'finished', status: null }),
      hcRead: 'claude: command not found',
      onClosePane: argv => closed.push([...argv]),
    })
    try {
      seedDraft(w.files, w.omh, 'r1')
      const res = await approveRun('r1', { sleep: async () => {} })
      const done = await res.background!(() => {})
      expect(done.ok).toBe(false)
      expect(done.text).toContain('/wt/repo/r1')
      expect(done.text).toContain('omh/r1')
      expect(done.text).toContain('/omh approve r1')
      expect(done.text).toContain('command not found')
      expect(closed.some(c => c[0] === 'hc' && c[1] === 'kill')).toBe(true)
      expect(w.files.has(`${w.omh}/runs/r1/draft.md`)).toBe(true)
    } finally {
      w.restore()
    }
  })

  test('lead timeout: closes pane, keeps worktree, reports timeout', async () => {
    let now = 0
    const closed: string[][] = []
    const w = makeWorld({
      now: () => now,
      hcRunAddr: 't7',
      hcStatus: () => ({ state: 'live', status: null }),
      onClosePane: argv => closed.push([...argv]),
    })
    try {
      seedDraft(w.files, w.omh, 'r1')
      const res = await approveRun('r1', {
        waitTimeoutMs: 2_000,
        pollMs: 1_000,
        sleep: async ms => {
          now += ms
        },
      })
      const done = await res.background!(() => {})
      expect(done.ok).toBe(false)
      expect(done.text).toContain('timed out')
      expect(done.text).toContain('/wt/repo/r1')
      expect(closed.some(c => c[0] === 'hc' && c[1] === 'kill')).toBe(true)
    } finally {
      w.restore()
    }
  })

  test('setup failure keeps worktree and leaves draft unapproved; retry re-runs setup and succeeds', async () => {
    let setupRuns = 0
    const w = makeWorld({
      config: { worktree: { on_approve: true, directory: '/wt', setup: 'bun install', lead_command: null } },
      setupResult: () => (++setupRuns === 1 ? err('network failed', 1) : ok('installed')),
      onHcRun: () => {
        w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t1', root: '/wt/repo/r1' }))
      },
    })
    try {
      const md = '# Setup test\n'
      seedDraft(w.files, w.omh, 'r1', md)
      const first = await approveRun('r1', { sleep: async () => {} })
      const firstDone = await first.background!(() => {})
      expect(firstDone.ok).toBe(false)
      expect(firstDone.text).toContain('network failed')
      expect(firstDone.text).toContain('/wt/repo/r1')
      expect(w.files.has(`${w.omh}/runs/r1/draft.md`)).toBe(true)

      // Retry: reuses worktree, runs setup again, succeeds
      const retry = await approveRun('r1', {
        sleep: async () => {
          if (w.files.has(`${w.omh}/approvals/r1`)) w.files.set(`${w.omh}/runs/r1/plan.approved`, `${draftDigest(md)}\n`)
        },
      })
      expect(retry.ok).toBe(true)
      expect(retry.text).toContain('reusing /wt/repo/r1')
      const retryDone = await retry.background!(() => {})
      expect(retryDone.ok).toBe(true)
      expect(setupRuns).toBe(2)
    } finally {
      w.restore()
    }
  })

  test('two runs approved one after another, and drafting right after approve', async () => {
    const w = makeWorld({
      onHcRun: argv => {
        const run = argv.find(a => a.startsWith('OMH_RUN='))!.slice('OMH_RUN='.length)
        const cwd = argv[argv.indexOf('--cwd') + 1]!
        const pane = run === 'r1' ? 'hc:t1' : 'hc:t2'
        w.files.set(`${w.omh}/runs/${run}/lead.json`, JSON.stringify({ pane, root: cwd }))
      },
    })
    try {
      seedDraft(w.files, w.omh, 'r1', '# One\n')
      const a1 = await approveRun('r1', {
        sleep: async () => {
          if (w.files.has(`${w.omh}/approvals/r1`)) w.files.set(`${w.omh}/runs/r1/plan.approved`, `${draftDigest('# One\n')}\n`)
        },
      })
      expect(a1.ok).toBe(true)
      // Immediately draft a second run while outer stays unbound
      const d2 = await draftPlan('# Two\n', 'two')
      expect(d2.ok).toBe(true)
      const r2 = w.files.get(`${w.omh}/current-run`)!.trim()
      expect((await a1.background!(() => {})).ok).toBe(true)
      // current-run still points to r2 (not cleared by r1 completing)
      expect(w.files.get(`${w.omh}/current-run`)?.trim()).toBe(r2)

      const a2 = await approveRun(r2, {
        sleep: async () => {
          if (w.files.has(`${w.omh}/approvals/${r2}`)) w.files.set(`${w.omh}/runs/${r2}/plan.approved`, `${draftDigest('# Two\n')}\n`)
        },
      })
      expect(a2.ok).toBe(true)
      expect((await a2.background!(() => {})).ok).toBe(true)
      expect(rt.paths?.boundRun).toBeNull()
    } finally {
      w.restore()
    }
  })

  test('session bound to run A can hand off run B while keeping its own binding to A', async () => {
    const w = makeWorld({
      boundRun: 'rA',
      hcRunAddr: 't8',
      onHcRun: () => {
        w.files.set(`${w.omh}/runs/rB/lead.json`, JSON.stringify({ pane: 'hc:t8', root: '/wt/repo/rB' }))
      },
    })
    try {
      w.files.set(`${w.omh}/runs/rA/plan.md`, '# A\n')
      w.files.set(`${w.omh}/runs/rB/draft.md`, '# B\n')
      const res = await approveRun('rB', {
        sleep: async () => {
          if (w.files.has(`${w.omh}/approvals/rB`)) w.files.set(`${w.omh}/runs/rB/plan.approved`, `${draftDigest('# B\n')}\n`)
        },
      })
      expect(res.ok).toBe(true)
      expect((await res.background!(() => {})).ok).toBe(true)
      expect(rt.paths?.boundRun).toBe('rA')
    } finally {
      w.restore()
    }
  })

  test('no-draft relaunch wakes the new lead directly via hcSend', async () => {
    const sent: string[][] = []
    const w = makeWorld({
      hcRunAddr: 't9',
      onHcRun: () => {
        w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t9', root: '/wt/repo/r1' }))
      },
      onHcSend: argv => sent.push([...argv]),
    })
    try {
      const md = '# Already approved\n'
      w.files.set(`${w.omh}/runs/r1/plan.md`, md)
      w.files.set(`${w.omh}/runs/r1/plan.approved`, `${draftDigest(md)}\n`)
      const res = await approveRun('r1', { sleep: async () => {} })
      expect(res.ok).toBe(true)
      const done = await res.background!(() => {})
      expect(done.ok).toBe(true)
      expect(sent).toHaveLength(1)
      expect(sent[0]!.join(' ')).toContain('You now lead run r1')
    } finally {
      w.restore()
    }
  })

  test('rejected drop file is reported clearly', async () => {
    const w = makeWorld({
      hcRunAddr: 't7',
      onHcRun: () => {
        w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t7', root: '/wt/repo/r1' }))
      },
    })
    try {
      seedDraft(w.files, w.omh, 'r1')
      const res = await approveRun('r1', {
        sleep: async () => {
          if (w.files.has(`${w.omh}/approvals/r1`)) {
            w.files.delete(`${w.omh}/approvals/r1`)
            w.files.set(`${w.omh}/approvals/r1.rejected`, 'bad')
          }
        },
      })
      const done = await res.background!(() => {})
      expect(done.ok).toBe(false)
      expect(done.text).toContain('rejected')
    } finally {
      w.restore()
    }
  })

  test('/omh close prints linked worktree path and branch when lead.json root is another worktree', async () => {
    const w = makeWorld({
      worktrees: ['worktree /wt/repo/r1\nHEAD aaa\nbranch refs/heads/omh/r1'],
    })
    try {
      w.files.set(`${w.omh}/runs/r1/plan.md`, '# Plan\n')
      w.files.set(`${w.omh}/runs/r1/finished.json`, '{}')
      w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: null, root: '/wt/repo/r1' }))
      const res = await closeRun('r1')
      expect(res.ok).toBe(true)
      expect(res.text).toContain('/wt/repo/r1')
      expect(res.text).toContain('omh/r1')
      expect(res.text).toContain('not merged or removed')
    } finally {
      w.restore()
    }
  })

  test('/omh runs help line mentions worktree and here', async () => {
    const w = makeWorld()
    try {
      seedDraft(w.files, w.omh, 'r1')
      const res = await listRuns()
      expect(res.text).toContain('worktree')
      expect(res.text).toContain('here')
    } finally {
      w.restore()
    }
  })
})

describe('hc placement fallback (Herdr mobile where label)', () => {
  test('uses herdr.space of a live terminal with matching where space name and checkout cwd', async () => {
    const $ = fakeHost({
      process: argv => {
        if (argv[0] !== 'hc') return undefined
        // As the real hc answers: `ls` has `where` but no labels; labels and the live folder come from `get`.
        const records: Record<string, unknown> = {
          t1: { labels: { where: 'my-proj / Claude' } },
          t2: { cwd: '/home/me', foreground: { cwd: '/other' }, labels: { where: 'my-proj / Shell', 'herdr.space': 'sp-wrong-cwd' } },
          t3: { cwd: '/home/me', foreground: { cwd: '/repo/sub' }, labels: { where: 'my-proj / Main', 'herdr.space': 'sp-matched' } },
        }
        if (argv[1] === 'get') return ok(JSON.stringify(records[argv.at(-1)!] ?? {}))
        if (argv[1] === 'ls' && argv.includes('--label')) return ok(JSON.stringify({ terminals: [] }))
        if (argv[1] === 'ls') {
          return ok(
            JSON.stringify({
              terminals: [
                { address: 't1', state: 'live', cwd: '/home/me', where: 'my-proj / Claude' },
                { address: 't2', state: 'live', cwd: '/home/me', where: 'my-proj / Shell' },
                { address: 't3', state: 'live', cwd: '/home/me', where: 'my-proj / Main' },
              ],
            }),
          )
        }
        return undefined
      },
    })
    const labels = await placement($, { cfg: { notify: false, panes: 'tab', grid: false }, root: '/repo', lead: 't1', maxPanes: 4 })
    expect(labels).toEqual({ 'herdr.space': 'sp-matched', 'herdr.tab': tabId('/repo', 1) })
  })

  test('falls back to spaceId(root) when where exists without a matching live sibling', async () => {
    const $ = fakeHost({
      process: argv => {
        if (argv[0] !== 'hc') return undefined
        if (argv[1] === 'get') return ok(JSON.stringify({ labels: { where: 'my-proj / Mobile' } }))
        if (argv[1] === 'ls') return ok(JSON.stringify({ terminals: [] }))
        return undefined
      },
    })
    const labels = await placement($, { cfg: { notify: false, panes: 'tab', grid: false }, root: '/repo', lead: 't1', maxPanes: 4 })
    expect(labels).toEqual({ 'herdr.space': spaceId('/repo'), 'herdr.tab': tabId('/repo', 1) })
  })

  test('returns {} when neither herdr.space nor where is present', async () => {
    const $ = fakeHost({
      process: argv => (argv[0] === 'hc' && argv[1] === 'get' ? ok(JSON.stringify({ labels: {} })) : undefined),
    })
    const labels = await placement($, { cfg: { notify: false, panes: 'tab', grid: false }, root: '/repo', lead: 't1', maxPanes: 4 })
    expect(labels).toEqual({})
  })
})

describe('review findings: races and fallbacks', () => {
  test('claude trust follows the main checkout, wherever the worktree lives', async () => {
    const list = 'worktree /repo\nHEAD a\nbranch refs/heads/main\n\nworktree /wt/repo/r1\nHEAD a\nbranch refs/heads/omh/r1\n'
    const check = (trusted: string) =>
      claudeTrustProblem(
        fakeHost({
          files: new Map([['/home/u/.claude.json', JSON.stringify({ projects: { [trusted]: { hasTrustDialogAccepted: true } } })]]),
          env: { HOME: '/home/u' },
          process: argv => (argv[0] === 'git' ? ok(list) : argv[0] === 'realpath' ? ok(argv[2]!) : undefined),
        }),
        '/wt/repo/r1',
      )
    expect(await check('/repo')).toBeNull()
    expect(await check('/elsewhere')).toContain('`cd /repo && claude`')
  })

  test('outside herdr and hc, auto approves here and opens nothing', async () => {
    let launched = false
    const w = makeWorld({ config: { backend: 'auto' }, onHcRun: () => (launched = true) })
    rt.selfTerminal = null
    try {
      seedDraft(w.files, w.omh, 'r1')
      const res = await approveRun('r1')
      expect(res.ok).toBe(true)
      expect(res.background).toBeUndefined()
      expect(res.text).toContain('not running in herdr or a herdr-core terminal')
      expect(rt.paths?.boundRun).toBe('r1')
      expect(launched).toBe(false)
    } finally {
      w.restore()
    }
  })

  test('the session that dropped the approval never claims it, even when the new lead dies first', async () => {
    let dead = false
    const w = makeWorld({
      hcRunAddr: 't7',
      onHcRun: () => w.files.set(`${w.omh}/runs/r1/lead.json`, JSON.stringify({ pane: 'hc:t7', root: '/wt/repo/r1' })),
      hcStatus: () => (dead ? { state: 'finished', status: null } : { state: 'live', status: { state: 'idle' } }),
    })
    try {
      seedDraft(w.files, w.omh, 'r1')
      let polls = 0
      const res = await approveRun('r1', {
        approvalWaitMs: 3_000,
        sleep: async () => {
          if (!w.files.has(`${w.omh}/approvals/r1`)) return
          dead = true
          polls++
          expect(await pollApprovals()).toEqual([])
        },
      })
      const done = await res.background!(() => undefined)
      expect(polls).toBeGreaterThan(0)
      expect(done.ok).toBe(false)
      expect(done.text).toContain('ended before it approved')
      expect(rt.paths?.boundRun).toBeNull()
      expect(rt.handingOff.size).toBe(0)
      expect(w.files.has(`${w.omh}/approvals/r1`)).toBe(false) // nothing left for a later poll to claim
      expect(w.files.has(`${w.omh}/runs/r1/draft.md`)).toBe(true)
    } finally {
      w.restore()
    }
  })

  test('a launch that outlived its lock does not release the next holder\'s', async () => {
    const w = makeWorld({ hcRunAddr: 't7', hcStatus: () => ({ state: 'finished', status: null }) })
    try {
      seedDraft(w.files, w.omh, 'r1')
      const res = await approveRun('r1', { sleep: async () => undefined })
      const owner = `${w.omh}/runs/r1/.launch.lock/owner`
      expect(w.files.get(owner)).toBeTruthy()
      w.files.set(owner, 'someone-else')
      await res.background!(() => undefined)
      expect(w.files.get(owner)).toBe('someone-else')
      expect((await approveRun('r1')).text).toContain('already opening')
    } finally {
      w.restore()
    }
  })

  test('`here` waits for a launch in flight instead of binding a second lead', async () => {
    const w = makeWorld({ hcRunAddr: 't7', hcStatus: () => ({ state: 'finished', status: null }) })
    try {
      seedDraft(w.files, w.omh, 'r1')
      const res = await approveRun('r1', { sleep: async () => undefined })
      const here = await approveRun('r1', { here: true })
      expect(here.ok).toBe(false)
      expect(here.text).toContain('already opening')
      await res.background!(() => undefined)
      expect((await approveRun('r1', { here: true })).ok).toBe(true)
    } finally {
      w.restore()
    }
  })

  test('approving from a linked worktree on herdr opens the new one from the main checkout', async () => {
    const calls: string[][] = []
    const $ = fakeHost({
      files: new Map([['/repo/.omh/runs/r2/draft.md', '# Two\n']]),
      assets: { agents: AGENTS, config: { ...DEFAULT_CFG, backend: 'herdr' } },
      env: { HOME: '/home/u', HERDR_ENV: '1' },
      lead: { pane: 'w1:p1', session: null },
      process: argv => {
        if (argv[0] === 'python3') return ok(argv[3]!)
        if (argv[0] === 'git') {
          if (argv[3] === 'rev-parse') return ok('/repo/.git\n')
          if (argv[3] === 'worktree' && argv[4] === 'list') return ok('worktree /repo\nHEAD a\nbranch refs/heads/main\n\nworktree /wt/repo/r1\nHEAD a\nbranch refs/heads/omh/r1\n')
          if (argv[3] === 'show-ref') return err('', 1)
          return ok()
        }
        if (argv[0] === 'herdr') {
          calls.push([...argv])
          return err('stop here')
        }
        return undefined
      },
    })
    const saved = { $: rt.$, paths: rt.paths, cfg: rt.cfg, selfPane: rt.selfPane, selfTerminal: rt.selfTerminal }
    Object.assign(rt, { $, cfg: null, paths: new Paths('/wt/repo/r1', '/repo/.omh', 'r1'), selfPane: 'w1:p1', selfTerminal: null })
    try {
      const res = await approveRun('r2')
      expect(res.background).toBeDefined()
      await res.background!(() => undefined)
      const open = calls.find(c => c[1] === 'worktree')!
      expect(open[open.indexOf('--cwd') + 1]).toBe('/repo')
      expect(open[open.indexOf('--path') + 1]).toBe('/wt/repo/r2')
      expect(rt.paths?.boundRun).toBe('r1')
    } finally {
      Object.assign(rt, saved)
    }
  })

  test('a wake is retried until herdr recognises the new agent; other errors are not', async () => {
    let calls = 0
    const code = { now: 'agent_not_ready' }
    const $ = fakeHost({
      lead: { pane: 'w1:p9', session: null },
      process: argv => {
        if (argv[0] !== 'herdr') return undefined
        calls++
        return calls < 3 ? { exitCode: 1, stdout: JSON.stringify({ error: { code: code.now, message: 'no' } }), stderr: '' } : ok('{}')
      },
    })
    await promptOwnTerminal($, 'go')
    expect(calls).toBe(3)
    calls = 0
    code.now = 'invalid_params'
    await expect(sendLeadPrompt($, 'w1:p9', 'go')).rejects.toThrow()
    expect(calls).toBe(1)
  })

  test('/omh close can name the worktree from inside it, and stays silent for the main checkout', async () => {
    const w = makeWorld({ worktrees: ['worktree /wt/repo/r1\nHEAD a\nbranch refs/heads/omh/r1'] })
    try {
      expect(await linkedWorktreeOf(w.$, '/wt/repo/r1', '/wt/repo/r1')).toEqual({ path: '/wt/repo/r1', branch: 'omh/r1' })
      expect(await linkedWorktreeOf(w.$, '/repo', '/repo')).toBeNull()
    } finally {
      w.restore()
    }
  })
})
