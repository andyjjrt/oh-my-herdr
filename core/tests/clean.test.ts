// /omh clean against a real temporary git repo, with hc played by the fake host.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cleanRun } from '../clean'
import { Paths } from '../files'
import type { ProcessRunResult } from '../host'
import { rt } from '../runtime'
import { fakeHost, type FakeHost } from '../testing/fake-host'

const saved = { $: rt.$, paths: rt.paths, cfg: rt.cfg, selfPane: rt.selfPane, selfTerminal: rt.selfTerminal }
let base: string
let repo: string
let wt: string
let files: Map<string, string>
let $: FakeHost
/** address → what `hc get` says */
let terminals: Record<string, { state: string; cwd: string; foreground?: { cwd: string }; status?: { state: string } }>
let hcDown: boolean

const real = (argv: readonly string[]): ProcessRunResult => {
  const r = Bun.spawnSync([...argv], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
  return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}
const git = (cwd: string, ...args: string[]): string => {
  const r = real(['git', '-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
  if (r.exitCode !== 0) throw new Error(r.stderr)
  return r.stdout.trim()
}
const commit = (cwd: string, file: string) => {
  writeFileSync(join(cwd, file), file)
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', file)
}
const hcCalls = (cmd: string) => $.calls.filter(c => c[0] === 'hc' && c[1] === cmd).map(c => c.at(-1))
const at = (root: string) => { rt.paths = new Paths(root, '/omh', null) }

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'omh-clean-')))
  repo = join(base, 'demo')
  wt = join(base, 'wts/demo/r1')
  mkdirSync(repo)
  git(repo, 'init', '-qb', 'main')
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')
  commit(repo, 'a.txt')
  git(repo, 'worktree', 'add', '-qb', 'omh/r1', wt)
  terminals = { t0: { state: 'live', cwd: repo }, t9: { state: 'live', cwd: wt, status: { state: 'done' } } }
  hcDown = false
  files = new Map([
    ['/omh/runs/r1/lead.json', JSON.stringify({ pane: 'hc:t9', root: wt })],
    ['/omh/runs/r1/closed.json', '{}'],
  ])
  $ = fakeHost({
    files,
    assets: { agents: {}, config: { backend: 'hc', worktree: { directory: join(base, 'wts') }, profiles: {}, categories: {} } },
    env: { HOME: '/home/u', PATH: '/usr/bin' },
    lead: { pane: 'hc:t0', session: null },
    process: argv => {
      if (argv[0] === 'git' || argv[0] === 'python3') return real(argv)
      if (argv[0] !== 'hc') return undefined
      if (hcDown) return { exitCode: 1, stdout: '', stderr: 'no server' }
      const ok = (v: unknown) => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: '' })
      const t = argv.at(-1)!
      if (argv[1] === 'ls') return ok({ terminals: Object.keys(terminals).map(address => ({ address })) })
      if (argv[1] === 'kill') delete terminals[t]
      return argv[1] !== 'get' || terminals[t] ? ok(terminals[t] ?? {}) : { exitCode: 1, stdout: '{"error":{"kind":"not_found"}}', stderr: '' }
    },
  })
  Object.assign(rt, { $, cfg: null, selfPane: null, selfTerminal: 't0' })
  at(repo)
})
afterEach(() => {
  Object.assign(rt, saved)
  rmSync(base, { recursive: true, force: true })
})

const branches = () => git(repo, 'branch', '--format=%(refname:short)').split('\n')
async function refused(why: string): Promise<void> {
  const res = await cleanRun('r1')
  expect(res.ok).toBe(false)
  expect(res.text).toContain(why)
  expect(existsSync(wt)).toBe(true)
  expect(branches()).toContain('omh/r1')
  expect(hcCalls('kill')).toEqual([])
}

describe('/omh clean', () => {
  test('a merged run: lead closed, worktree and branch removed, run files kept', async () => {
    commit(wt, 'b.txt')
    git(repo, 'merge', '-q', '--ff-only', 'omh/r1')
    mkdirSync(join(wt, 'node_modules'))
    writeFileSync(join(wt, 'node_modules/x'), '')

    const listed = await cleanRun()
    expect(listed.text).toMatch(/r1.*hc:t9.*yes.*node_modules/)
    expect(existsSync(wt)).toBe(true)

    const res = await cleanRun('r1')
    expect(res.ok).toBe(true)
    expect(res.text).toContain('node_modules/')
    expect(hcCalls('kill')).toEqual(['t9'])
    expect(existsSync(wt)).toBe(false)
    expect(branches()).toEqual(['main'])
    expect(files.has('/omh/runs/r1/lead.json')).toBe(true)
    expect((await cleanRun()).text).toContain('nothing to clean')
    expect((await cleanRun('r1')).ok).toBe(false)
  })

  test('refuses a run that is not closed, and does not list it', async () => {
    files.delete('/omh/runs/r1/closed.json')
    await refused('not closed')
    expect((await cleanRun()).text).toContain('nothing to clean')
  })

  test('refuses uncommitted and untracked files, also when git is set to hide them', async () => {
    writeFileSync(join(wt, 'a.txt'), 'changed')
    await refused('a.txt')
    git(wt, 'checkout', '-q', '.')
    git(repo, 'config', 'status.showUntrackedFiles', 'no')
    writeFileSync(join(wt, 'new.txt'), '')
    await refused('new.txt')
  })

  test('refuses commits that are not in the current branch', async () => {
    commit(wt, 'b.txt')
    await refused('commits that are not in')
    expect((await cleanRun()).text).toContain('commits that are not in')
  })

  test('refuses while the lead works or waits, or another terminal is in the worktree', async () => {
    for (const state of ['working', 'blocked']) {
      terminals.t9!.status = { state }
      await refused(`hc:t9 is ${state}`)
    }
    terminals.t9!.status = { state: 'idle' }
    terminals.t5 = { state: 'live', cwd: '/home/u', foreground: { cwd: join(wt, 'src') } } // went there with cd
    await refused('hc:t5')
  })

  test('refuses when the terminals cannot be listed, and from inside the worktree', async () => {
    hcDown = true
    await refused('cannot tell which terminals')
    hcDown = false
    at(wt)
    await refused('this session is in that worktree')
  })

  test("leaves a terminal alone that has taken over the lead's address", async () => {
    terminals.t9 = { state: 'live', cwd: repo, status: { state: 'working' } }
    expect((await cleanRun('r1')).ok).toBe(true)
    expect(hcCalls('kill')).toEqual([])
  })

  test('a checkout the user made is not cleaned', async () => {
    const own = join(base, 'own')
    git(repo, 'worktree', 'remove', wt)
    git(repo, 'worktree', 'add', '-qb', 'feat/x', own)
    files.set('/omh/runs/r1/lead.json', JSON.stringify({ pane: 'hc:t9', root: own }))
    const res = await cleanRun('r1')
    expect(res.text).toContain('no worktree of its own')
    expect(existsSync(own)).toBe(true)
  })

  test('says what was done when git refuses halfway', async () => {
    git(repo, 'worktree', 'lock', wt)
    const res = await cleanRun('r1')
    expect(res.ok).toBe(false)
    expect(res.text).toContain('closed lead hc:t9')
    expect(res.text).toContain('could not remove worktree')
    expect(existsSync(wt)).toBe(true)
  })

  test('a lead in a herdr pane', async () => {
    files.set('/omh/runs/r1/lead.json', JSON.stringify({ pane: 'w2:p1', root: wt }))
    delete terminals.t9
    const base = $.process.run
    const herdr: string[][] = []
    $.process.run = async (argv, init) => {
      if (argv[0] !== 'herdr') return base(argv, init)
      herdr.push([...argv])
      const result = argv[2] === 'list' ? { panes: [{ pane_id: 'w1:p1', cwd: repo }, { pane_id: 'w2:p1', cwd: wt }] } : { agent: { agent_status: 'idle' } }
      return { exitCode: 0, stdout: JSON.stringify({ result }), stderr: '' }
    }
    expect((await cleanRun('r1')).ok).toBe(true)
    expect(herdr.at(-1)!.slice(1)).toEqual(['pane', 'close', 'w2:p1'])
    expect(existsSync(wt)).toBe(false)
  })
})
