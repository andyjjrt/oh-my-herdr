// Worktree creation, dirty detection, setup, lead launch (hc & herdr) and lead readiness polling.
// Uses the fake host for all backend/CLI tests, plus one isolated real-git test in a temp dir.

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { leadTabId, spaceId } from '../hc'
import { HerdrError } from '../herdr'
import type { ProcessRunInit, ProcessRunResult } from '../host'
import { fakeHost, type FakeProcess } from '../testing/fake-host'
import {
  ensureWorktree,
  isSafeRunId,
  parsePorcelainZ,
  parseWorktreeList,
  repoNameFromCommonDir,
  runSetup,
  startLead,
  trackedChanges,
  waitForLead,
  worktreeTarget,
} from '../worktree'

const ok = (stdout = ''): ProcessRunResult => ({ exitCode: 0, stdout, stderr: '' })
const err = (stderr = '', exitCode = 1): ProcessRunResult => ({ exitCode, stdout: '', stderr })

describe('worktree: pure helpers', () => {
  test('repoNameFromCommonDir handles normal .git, linked worktrees, .bare hubs, and bare repos', () => {
    expect(repoNameFromCommonDir('/Users/me/codes/oh-my-herdr/.git')).toBe('oh-my-herdr')
    expect(repoNameFromCommonDir('/Users/me/codes/oh-my-herdr/.git/')).toBe('oh-my-herdr')
    expect(repoNameFromCommonDir('/Users/me/repos/app/.bare')).toBe('app')
    expect(repoNameFromCommonDir('/Users/me/repos/app.git')).toBe('app')
    expect(repoNameFromCommonDir('/Users/me/repos/app')).toBe('app')
    expect(repoNameFromCommonDir('/')).toBeNull()
    expect(repoNameFromCommonDir('')).toBeNull()
  })

  test('worktreeTarget builds path and branch and rejects escaping or unsafe run ids', () => {
    expect(worktreeTarget({ directory: '/home/u/.herdr/worktrees/', repoName: 'demo', run: '20261227-feat' })).toEqual({
      path: '/home/u/.herdr/worktrees/demo/20261227-feat',
      branch: 'omh/20261227-feat',
    })

    for (const bad of ['', '.', '..', '../escape', 'a/b', 'a\\b', '-flag', '.hidden', 'a..b', 'run.lock', 'run.', 'with space']) {
      expect(isSafeRunId(bad)).toBe(false)
      const r = worktreeTarget({ directory: '/wt', repoName: 'demo', run: bad })
      expect('error' in r).toBe(true)
    }
  })

  test('parsePorcelainZ separates tracked changes from untracked and preserves odd names', () => {
    const out = [
      'M  staged.ts',
      ' M unstaged with spaces.ts',
      'MM both "quoted".ts',
      'R  new name.ts',
      'old name.ts',
      'C  copied.ts',
      'origin.ts',
      '?? untracked file.txt',
      '?? dir/weird\nname.txt',
      '!! ignored.log',
      '',
    ].join('\0')
    expect(parsePorcelainZ(out)).toEqual({
      tracked: ['staged.ts', 'unstaged with spaces.ts', 'both "quoted".ts', 'new name.ts', 'copied.ts'],
      untracked: ['untracked file.txt', 'dir/weird\nname.txt'],
      hasUntracked: true,
    })
    expect(parsePorcelainZ('')).toEqual({ tracked: [], untracked: [], hasUntracked: false })
  })

  test('parseWorktreeList parses normal, detached, bare and prunable entries', () => {
    const out = [
      'worktree /repo',
      'HEAD 1111111',
      'branch refs/heads/main',
      '',
      'worktree /wt/repo/r1',
      'HEAD 2222222',
      'branch refs/heads/omh/r1',
      '',
      'worktree /wt/repo/det',
      'HEAD 3333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n')
    expect(parseWorktreeList(out)).toEqual([
      { path: '/repo', head: '1111111', branch: 'main', bare: false, detached: false, prunable: false },
      { path: '/wt/repo/r1', head: '2222222', branch: 'omh/r1', bare: false, detached: false, prunable: false },
      { path: '/wt/repo/det', head: '3333333', branch: null, bare: false, detached: true, prunable: true },
    ])
  })
})

describe('trackedChanges (fake host)', () => {
  test('calls git status --porcelain=v1 -z and reports tracked vs untracked', async () => {
    const $ = fakeHost({
      process: argv => {
        if (argv[0] === 'git' && argv[3] === 'status') {
          return ok(' M src/a.ts\0?? scratch.md\0')
        }
        return undefined
      },
    })
    const r = await trackedChanges($, '/repo')
    expect(r).toEqual({ tracked: ['src/a.ts'], untracked: ['scratch.md'], hasUntracked: true })
    expect($.calls[0]).toEqual(['git', '-C', '/repo', 'status', '--porcelain=v1', '-z'])
  })
})

describe('ensureWorktree (fake host)', () => {
  const gitProcess = (opts: {
    commonDir?: string
    worktreeList?: string
    branchExists?: boolean
    addResult?: ProcessRunResult
    realpathMap?: Record<string, string>
  }): FakeProcess => {
    return argv => {
      if (argv[0] === 'python3' && argv[1] === '-c' && argv[2]?.includes('os.path.realpath')) {
        const p = argv[3]!
        if (opts.realpathMap) {
          for (const [from, to] of Object.entries(opts.realpathMap)) {
            if (p === from || p.startsWith(`${from}/`)) return ok(to + p.slice(from.length))
          }
        }
        return ok(p)
      }
      if (argv[0] !== 'git') return undefined
      const cmd = argv[3]
      if (cmd === 'rev-parse') return ok(`${opts.commonDir ?? '/repo/.git'}\n`)
      if (cmd === 'worktree' && argv[4] === 'list') return ok(opts.worktreeList ?? 'worktree /repo\nHEAD aaa\nbranch refs/heads/main\n')
      if (cmd === 'show-ref') return opts.branchExists ? ok() : err('', 1)
      if (cmd === 'worktree' && argv[4] === 'add') return opts.addResult ?? ok()
      return undefined
    }
  }

  test('creates a new worktree and branch from HEAD when neither exists', async () => {
    const $ = fakeHost({ process: gitProcess({ branchExists: false }) })
    const r = await ensureWorktree($, { root: '/repo', directory: '/wt', run: 'r1' })
    expect(r).toEqual({ path: '/wt/repo/r1', branch: 'omh/r1', created: true })
    expect($.calls.find(c => c[3] === 'worktree' && c[4] === 'add')).toEqual([
      'git', '-C', '/repo', 'worktree', 'add', '-b', 'omh/r1', '/wt/repo/r1', 'HEAD',
    ])
  })

  test('reuses an existing worktree when real paths match (macOS /tmp vs /private/tmp)', async () => {
    const $ = fakeHost({
      process: gitProcess({
        worktreeList: [
          'worktree /private/tmp/repo',
          'HEAD aaa',
          'branch refs/heads/main',
          '',
          'worktree /private/tmp/wt/repo/r1',
          'HEAD bbb',
          'branch refs/heads/omh/r1',
        ].join('\n'),
        realpathMap: { '/tmp': '/private/tmp' },
      }),
    })
    const r = await ensureWorktree($, { root: '/tmp/repo', directory: '/tmp/wt', run: 'r1' })
    expect(r).toEqual({ path: '/private/tmp/wt/repo/r1', branch: 'omh/r1', created: false })
    expect($.calls.some(c => c[3] === 'worktree' && c[4] === 'add')).toBe(false)
  })

  test('attaches to an existing branch that has no worktree', async () => {
    const $ = fakeHost({ process: gitProcess({ branchExists: true }) })
    const r = await ensureWorktree($, { root: '/repo', directory: '/wt', run: 'r1' })
    expect(r).toEqual({ path: '/wt/repo/r1', branch: 'omh/r1', created: true })
    expect($.calls.find(c => c[3] === 'worktree' && c[4] === 'add')).toEqual([
      'git', '-C', '/repo', 'worktree', 'add', '/wt/repo/r1', 'omh/r1',
    ])
  })

  test('returns an error without mutating when the path exists but is not that worktree', async () => {
    const $ = fakeHost({
      files: [['/wt/repo/r1/stray.txt', 'hello']],
      process: gitProcess({}),
    })
    const r = await ensureWorktree($, { root: '/repo', directory: '/wt', run: 'r1' })
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.error).toContain('already exists')
    expect($.calls.some(c => c[3] === 'worktree' && c[4] === 'add')).toBe(false)
  })

  test('returns an error without mutating when the path is a worktree on another branch', async () => {
    const $ = fakeHost({
      process: gitProcess({
        worktreeList: 'worktree /repo\nHEAD a\nbranch refs/heads/main\n\nworktree /wt/repo/r1\nHEAD b\nbranch refs/heads/other\n',
      }),
    })
    const r = await ensureWorktree($, { root: '/repo', directory: '/wt', run: 'r1' })
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.error).toContain('other')
    expect($.calls.some(c => c[3] === 'worktree' && c[4] === 'add')).toBe(false)
  })

  test('returns an error without mutating when the branch is checked out elsewhere', async () => {
    const $ = fakeHost({
      process: gitProcess({
        worktreeList: 'worktree /repo\nHEAD a\nbranch refs/heads/main\n\nworktree /somewhere/else\nHEAD b\nbranch refs/heads/omh/r1\n',
      }),
    })
    const r = await ensureWorktree($, { root: '/repo', directory: '/wt', run: 'r1' })
    expect('error' in r).toBe(true)
    if ('error' in r) expect(r.error).toContain('/somewhere/else')
    expect($.calls.some(c => c[3] === 'worktree' && c[4] === 'add')).toBe(false)
  })

  test('rejects escaping run ids before running any git command', async () => {
    const $ = fakeHost({ process: gitProcess({}) })
    const r = await ensureWorktree($, { root: '/repo', directory: '/wt', run: '../escape' })
    expect('error' in r).toBe(true)
    expect($.calls).toEqual([])
  })
})

describe('runSetup (fake host)', () => {
  test('runs the command with cwd = worktree and returns ok on exit 0', async () => {
    let seenInit: ProcessRunInit | undefined
    const $ = fakeHost({
      process: (argv, init) => {
        if (argv[0] === 'sh') {
          seenInit = init
          return ok('installed\n')
        }
        return undefined
      },
    })
    expect(await runSetup($, { path: '/wt/repo/r1', command: 'bun install', timeoutMs: 5000 })).toEqual({ ok: true })
    expect($.calls[0]).toEqual(['sh', '-c', 'bun install'])
    expect(seenInit).toEqual({ cwd: '/wt/repo/r1', timeoutMs: 5000 })
  })

  test('returns an error with the tail of output on failure', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join('\n')
    const $ = fakeHost({
      process: argv => (argv[0] === 'sh' ? { exitCode: 2, stdout: lines, stderr: 'fatal: missing dep' } : undefined),
    })
    const r = await runSetup($, { path: '/wt/repo/r1', command: 'bun install' })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('exit 2')
      expect(r.error).toContain('fatal: missing dep')
      expect(r.error).toContain('line-30')
      expect(r.error).not.toContain('line-1\n')
    }
  })
})

describe('startLead (fake host)', () => {
  test('hc backend: exact argv, deterministic space/tab labels, OMH_RUN, clears OMH_ROLE, no secrets', async () => {
    const $ = fakeHost({
      env: {
        PATH: '/usr/local/bin:/usr/bin',
        CLAUDE_CONFIG_DIR: '/home/u/.claude',
        OMH_DIR: '/repo/.omh',
        OMH_CONFIG: '/home/u/.config/omh.json',
        OMH_ROLE: 'worker',
        CLAUDE_CODE_OAUTH_TOKEN: 'secret-oauth-token',
        OPENCODE_API_KEY: 'secret-oc-key',
        TYPESAFE_API_KEY: 'secret-ts-key',
      },
      process: argv => (argv[0] === 'hc' && argv[1] === 'run' ? ok(JSON.stringify({ address: 't42' })) : undefined),
    })
    const res = await startLead($, {
      kind: 'hc',
      run: '20261227-feat',
      cwd: '/wt/repo/20261227-feat',
      command: ['claude', '--model', 'opus'],
    })
    expect(res).toEqual({ pane: 'hc:t42' })
    expect($.calls).toHaveLength(1)
    const argv = $.calls[0]!
    expect(argv).toEqual([
      'hc',
      'run',
      '--json',
      '--bg',
      '--outlive-parent',
      '--no-notify',
      '--no-parent',
      '--cwd',
      '/wt/repo/20261227-feat',
      '--name',
      'omh-lead-20261227-feat',
      '--label',
      `herdr.space=${spaceId('/wt/repo/20261227-feat')}`,
      '--label',
      `herdr.tab=${leadTabId('/wt/repo/20261227-feat')}`,
      '--label',
      'omh.lead=20261227-feat',
      '--',
      'env',
      '-u',
      'OMH_ROLE',
      'PATH=/usr/local/bin:/usr/bin',
      'CLAUDE_CONFIG_DIR=/home/u/.claude',
      'OMH_DIR=/repo/.omh',
      'OMH_CONFIG=/home/u/.config/omh.json',
      'OMH_RUN=20261227-feat',
      'claude',
      '--model',
      'opus',
    ])
    const joined = argv.join(' ')
    expect(joined).not.toContain('OMH_ROLE=worker')
    expect(joined).not.toContain('secret-oauth-token')
    expect(joined).not.toContain('secret-oc-key')
    expect(joined).not.toContain('secret-ts-key')
  })

  test('herdr backend (fresh workspace): opens worktree with --no-focus and runs lead without OMH_ROLE=worker or secrets', async () => {
    const $ = fakeHost({
      env: {
        PATH: '/usr/bin',
        OMH_DIR: '/repo/.omh',
        OMH_ROLE: 'worker',
        CLAUDE_CODE_OAUTH_TOKEN: 'secret-token',
      },
      process: argv => {
        if (argv[0] === 'herdr' && argv[1] === 'worktree' && argv[2] === 'open') {
          return ok(
            JSON.stringify({
              result: {
                workspace: { workspace_id: 'w9' },
                tab: { tab_id: 'w9:t1' },
                root_pane: { pane_id: 'w9:p1' },
                already_open: false,
              },
            }),
          )
        }
        if (argv[0] === 'herdr' && argv[1] === 'pane' && argv[2] === 'run') return ok('{}')
        return undefined
      },
    })
    const res = await startLead($, {
      kind: 'herdr',
      run: 'r1',
      cwd: '/wt/repo/r1',
      repoRoot: '/repo',
      command: ['claude'],
    })
    expect(res).toEqual({ pane: 'w9:p1' })
    expect($.calls[0]).toEqual([
      'herdr', 'worktree', 'open', '--cwd', '/repo', '--path', '/wt/repo/r1', '--label', 'r1', '--no-focus',
    ])
    expect($.calls[1]).toEqual([
      'herdr', 'pane', 'run', 'w9:p1', 'cd /wt/repo/r1 && env -u OMH_ROLE PATH=/usr/bin OMH_DIR=/repo/.omh OMH_RUN=r1 claude',
    ])
    const allArgs = $.calls.flat().join(' ')
    expect(allArgs).not.toContain('OMH_ROLE=worker')
    expect(allArgs).not.toContain('secret-token')
  })

  test('herdr backend (already_open workspace): opens a fresh tab without OMH_ROLE=worker', async () => {
    const $ = fakeHost({
      env: { PATH: '/usr/bin' },
      process: argv => {
        if (argv[0] === 'herdr' && argv[1] === 'worktree' && argv[2] === 'open') {
          return ok(
            JSON.stringify({
              result: {
                workspace: { workspace_id: 'w9' },
                tab: { tab_id: 'w9:t1' },
                root_pane: { pane_id: 'w9:p1' },
                already_open: true,
              },
            }),
          )
        }
        if (argv[0] === 'herdr' && argv[1] === 'tab' && argv[2] === 'create') {
          return ok(JSON.stringify({ result: { tab: { tab_id: 'w9:t2' }, root_pane: { pane_id: 'w9:p2' } } }))
        }
        if (argv[0] === 'herdr' && argv[1] === 'pane' && argv[2] === 'run') return ok('{}')
        return undefined
      },
    })
    const res = await startLead($, { kind: 'herdr', run: 'r1', cwd: '/wt/repo/r1', repoRoot: '/repo', command: ['opencode'] })
    expect(res).toEqual({ pane: 'w9:p2' })
    expect($.calls[1]).toEqual(['herdr', 'tab', 'create', '--workspace', 'w9', '--label', 'r1', '--cwd', '/wt/repo/r1', '--no-focus'])
    expect($.calls.flat().join(' ')).not.toContain('OMH_ROLE=worker')
  })

  test('herdr backend throws HerdrError when worktree open omits ids', async () => {
    const $ = fakeHost({
      process: argv => (argv[0] === 'herdr' && argv[1] === 'worktree' ? ok(JSON.stringify({ result: {} })) : undefined),
    })
    await expect(
      startLead($, { kind: 'herdr', run: 'r1', cwd: '/wt/repo/r1', repoRoot: '/repo', command: ['claude'] }),
    ).rejects.toBeInstanceOf(HerdrError)
  })
})

describe('waitForLead (fake host)', () => {
  test('returns ok once lead.json names that pane and root', async () => {
    let polls = 0
    let now = 1_000
    const $ = fakeHost({
      now: () => now,
      process: argv => {
        if (argv[0] === 'hc' && argv[1] === 'get') return ok(JSON.stringify({ state: 'live', status: null }))
        return undefined
      },
    })
    const res = await waitForLead($, {
      run: 'r1',
      pane: 'hc:t7',
      root: '/wt/repo/r1',
      timeoutMs: 10_000,
      pollMs: 1_000,
      sleep: async ms => {
        now += ms
      },
      readLead: async () => {
        polls++
        return polls >= 3 ? { pane: 'hc:t7', root: '/wt/repo/r1' } : { pane: 'hc:t1', root: '/repo' }
      },
    })
    expect(res).toEqual({ ok: true })
    expect(polls).toBe(3)
  })

  test('returns early with status=gone when the terminal ends', async () => {
    const $ = fakeHost({
      process: argv => {
        if (argv[0] === 'hc' && argv[1] === 'get') return ok(JSON.stringify({ state: 'finished', status: null }))
        if (argv[0] === 'hc' && argv[1] === 'read') return ok('command not found: claude\n')
        return undefined
      },
    })
    const res = await waitForLead($, {
      run: 'r1',
      pane: 'hc:t7',
      root: '/wt/repo/r1',
      timeoutMs: 10_000,
      sleep: async () => {},
      readLead: async () => null,
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.status).toBe('gone')
      expect(res.screen).toContain('command not found')
    }
  })

  test('returns early with status=blocked when the lead stops at a prompt', async () => {
    const $ = fakeHost({
      process: argv => {
        if (argv[0] === 'hc' && argv[1] === 'get') return ok(JSON.stringify({ state: 'live', status: { state: 'blocked' } }))
        if (argv[0] === 'hc' && argv[1] === 'read') return ok('Do you trust the files in this folder?\n')
        return undefined
      },
    })
    const res = await waitForLead($, {
      run: 'r1',
      pane: 'hc:t7',
      root: '/wt/repo/r1',
      timeoutMs: 10_000,
      sleep: async () => {},
      readLead: async () => null,
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.status).toBe('blocked')
      expect(res.reason).toContain('prompt')
      expect(res.screen).toContain('trust')
    }
  })

  test('returns status=timeout when lead.json never binds before deadline', async () => {
    let now = 0
    const $ = fakeHost({
      now: () => now,
      process: argv => {
        if (argv[0] === 'hc' && argv[1] === 'get') return ok(JSON.stringify({ state: 'live', status: null }))
        if (argv[0] === 'hc' && argv[1] === 'read') return ok('loading...\n')
        return undefined
      },
    })
    const res = await waitForLead($, {
      run: 'r1',
      pane: 'hc:t7',
      root: '/wt/repo/r1',
      timeoutMs: 3_000,
      pollMs: 1_000,
      sleep: async ms => {
        now += ms
      },
      readLead: async () => null,
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.status).toBe('timeout')
      expect(res.screen).toContain('loading')
    }
  })
})

describe('worktree: real git integration', () => {
  test('create, reuse, attach existing branch, conflicts, and trackedChanges on a real temp repo', async () => {
    const base = mkdtempSync(join(tmpdir(), 'omh-wt-test-'))
    const repo = join(base, 'demo-repo')
    const wtDir = join(base, 'worktrees')
    mkdirSync(repo)

    const runReal: FakeProcess = (argv, init) => {
      const proc = Bun.spawnSync([...argv], {
        cwd: init?.cwd,
        env: { ...process.env, ...(init?.env ?? {}) },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      return {
        exitCode: proc.exitCode,
        stdout: proc.stdout.toString(),
        stderr: proc.stderr.toString(),
      }
    }

    const realHost = fakeHost({ process: runReal })
    // Wire fs.exists to real disk so ensureWorktree's path-conflict check sees real files.
    realHost.fs.exists = async p => existsSync(p)

    try {
      const git = (...args: string[]) => {
        const r = runReal(['git', '-C', repo, ...args]) as ProcessRunResult
        if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
      }
      git('init', '-b', 'main')
      git('config', 'user.email', 'test@example.com')
      git('config', 'user.name', 'Test')
      writeFileSync(join(repo, 'hello.txt'), 'v1\n')
      writeFileSync(join(repo, 'with space.txt'), 's1\n')
      git('add', '.')
      git('commit', '-m', 'init')

      // Clean repo
      expect(await trackedChanges(realHost, repo)).toEqual({ tracked: [], untracked: [], hasUntracked: false })

      // Untracked + modified tracked file with space
      writeFileSync(join(repo, 'untracked.txt'), 'u\n')
      writeFileSync(join(repo, 'with space.txt'), 's2\n')
      expect(await trackedChanges(realHost, repo)).toEqual({
        tracked: ['with space.txt'],
        untracked: ['untracked.txt'],
        hasUntracked: true,
      })

      // Create new worktree
      const created = await ensureWorktree(realHost, { root: repo, directory: wtDir, run: 'r1' })
      expect('error' in created).toBe(false)
      if (!('error' in created)) {
        expect(created.created).toBe(true)
        expect(created.branch).toBe('omh/r1')
        expect(created.path).toBe(realpathSync(join(wtDir, 'demo-repo', 'r1')))
        expect(existsSync(join(created.path, 'hello.txt'))).toBe(true)
      }

      // Reuse same worktree
      const reused = await ensureWorktree(realHost, { root: repo, directory: wtDir, run: 'r1' })
      expect(reused).toEqual({ path: realpathSync(join(wtDir, 'demo-repo', 'r1')), branch: 'omh/r1', created: false })

      // Existing branch without worktree -> attaches cleanly
      git('branch', 'omh/r2')
      const attached = await ensureWorktree(realHost, { root: repo, directory: wtDir, run: 'r2' })
      expect(attached).toEqual({ path: realpathSync(join(wtDir, 'demo-repo', 'r2')), branch: 'omh/r2', created: true })

      // Path conflict (non-worktree directory at target path)
      const conflictDir = join(wtDir, 'demo-repo', 'r3')
      mkdirSync(conflictDir, { recursive: true })
      writeFileSync(join(conflictDir, 'keep.txt'), 'keep')
      const conflict = await ensureWorktree(realHost, { root: repo, directory: wtDir, run: 'r3' })
      expect('error' in conflict).toBe(true)
      expect(existsSync(join(conflictDir, 'keep.txt'))).toBe(true)

      // Branch checked out elsewhere
      const elsewhere = join(base, 'elsewhere')
      git('worktree', 'add', '-b', 'omh/r4', elsewhere, 'HEAD')
      const branchConflict = await ensureWorktree(realHost, { root: repo, directory: wtDir, run: 'r4' })
      expect('error' in branchConflict).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
