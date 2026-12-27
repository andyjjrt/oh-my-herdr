// Core actions on a host with no subagent capability: a task routed to a subagent profile must be
// refused with a clear message, not crash on a missing method.

import { describe, expect, test } from 'bun:test'

import { dispatch, spawn } from '../actions'
import { Paths } from '../files'
import { optionsOf, rt } from '../runtime'
import { fakeHost } from '../testing/fake-host'

const AGENTS = { claude: { launch: 'herdr-kind', kind: 'claude', bin: 'claude' }, subagent: { launch: 'subagent' } }
const CONFIG = {
  profiles: {
    'sub-explore': { agent: 'subagent', family: 'claude', subagent_type: 'Explore', model: 'haiku' },
  },
  categories: { explore: ['sub-explore'] },
}

const LAUNCH_AGENTS = {
  agy: {
    launch: 'herdr-kind',
    kind: 'agy',
    bin: 'agy',
    args: ['--settings', '{"trustedWorkspaces":["{cwd}"],"permissions":{"allow":["write_file({omh_dir})"]}}'],
  },
  claude: { launch: 'herdr-kind', kind: 'claude', bin: 'claude', trust: 'claude-json' },
}

const herdrOk = (argv: readonly string[]) => {
  if (argv[0] !== 'herdr') return undefined
  if (argv[1] === 'tab' && argv[2] === 'create') return { exitCode: 0, stdout: JSON.stringify({ result: { tab: { tab_id: 'T9' }, root_pane: { pane_id: 'P9' } } }), stderr: '' }
  return { exitCode: 0, stdout: '{}', stderr: '' }
}

/** A fake host bound to rt, restored after the test. */
function bindHost(files: Map<string, string>, agents: unknown, config: unknown, env: Record<string, string> = {}) {
  const host = fakeHost({ assets: { agents, config }, env: { HERDR_ENV: '1', HOME: '/home/u', ...env }, lead: { pane: 'w1:p1', session: null }, files, process: herdrOk })
  const saved = {
    $: rt.$, paths: rt.paths, cfg: rt.cfg, selfPane: rt.selfPane, selfTerminal: rt.selfTerminal, options: rt.options,
    paneSeen: rt.paneSeen, wakeGuards: rt.wakeGuards, watchers: rt.watchers, timers: rt.timers, queues: rt.queues, versions: rt.versions,
  }
  rt.$ = host as never
  rt.paths = new Paths('/work', '/work/.omh')
  rt.cfg = null
  rt.selfPane = null
  rt.selfTerminal = null
  rt.options = optionsOf({})
  rt.paneSeen = new Map()
  rt.wakeGuards = new Map()
  rt.watchers = new Map()
  rt.timers = new Map()
  rt.queues = new Map()
  rt.versions = null
  return { host, restore: () => Object.assign(rt, saved) }
}

describe('agent launch args and claude trust preflight', () => {
  test('an agy spawn gets the expanded settings, agent args before profile args', async () => {
    const { host, restore } = bindHost(
      new Map(),
      LAUNCH_AGENTS,
      { backend: 'herdr', profiles: { 'agy-gemini': { agent: 'agy', family: 'gemini', args: ['--model', 'gemini-4-neon-medium'] } }, categories: { deep: ['agy-gemini'] } },
    )
    try {
      const r = await spawn({ name: 'agy1', profile: 'agy-gemini', cwd: '/work/wt' })
      expect('worker' in r).toBe(true)
      const start = host.calls.find(c => c[0] === 'herdr' && c[1] === 'agent' && c[2] === 'start')!
      const argv = start.slice(start.indexOf('--') + 1)
      expect(argv).toEqual([
        '--settings',
        '{"trustedWorkspaces":["/work/wt"],"permissions":{"allow":["write_file(/work/.omh)"]}}',
        '--model',
        'gemini-4-neon-medium',
      ])
    } finally {
      restore()
    }
  })

  test('a claude spawn in an untrusted cwd fails before a pane is made, with the fix', async () => {
    const files = new Map([['/home/u/.claude.json', JSON.stringify({ projects: { '/elsewhere': { hasTrustDialogAccepted: true } } })]])
    const { host, restore } = bindHost(files, LAUNCH_AGENTS, {
      backend: 'herdr',
      profiles: { 'claude-sonnet': { agent: 'claude', family: 'claude', args: ['--model', 'sonnet'] } },
      categories: { deep: ['claude-sonnet'] },
    })
    try {
      const r = await spawn({ name: 'c1', profile: 'claude-sonnet', cwd: '/work/packages/api' })
      expect('text' in r).toBe(true)
      const text = 'text' in r ? r.text : ''
      expect(text).toContain('claude has not trusted /work/packages/api (per')
      expect(text).toContain('`cd /work/packages/api && claude`')
      expect(text).toContain('Yes, I trust this folder')
      expect(text).toContain('main checkout covers all its worktrees')
      expect(host.calls.some(c => c[0] === 'herdr' && c[1] === 'tab')).toBe(false)
    } finally {
      restore()
    }
  })

  const claudeConfig = {
    backend: 'herdr',
    profiles: { 'claude-sonnet': { agent: 'claude', family: 'claude', args: ['--model', 'sonnet'] } },
    categories: { deep: ['claude-sonnet'] },
  }
  const startsPane = async (files: Map<string, string>, env: Record<string, string> = {}, config: unknown = claudeConfig) => {
    const { host, restore } = bindHost(files, LAUNCH_AGENTS, config, env)
    try {
      const r = await spawn({ name: 'c1', profile: 'claude-sonnet', cwd: '/work/packages/api' })
      return { ok: 'worker' in r, text: 'text' in r ? r.text : '', tab: host.calls.some(c => c[0] === 'herdr' && c[1] === 'tab') }
    } finally {
      restore()
    }
  }

  test('the preflight is skipped when ~/.claude.json is missing or garbled', async () => {
    expect((await startsPane(new Map())).tab).toBe(true)
    expect((await startsPane(new Map([['/home/u/.claude.json', '{not json']]))).tab).toBe(true)
  })

  test('the preflight reads $CLAUDE_CONFIG_DIR/.claude.json when set, and an ancestor counts', async () => {
    const files = new Map([
      ['/home/u/.claude.json', JSON.stringify({ projects: {} })],
      ['/cfg/.claude.json', JSON.stringify({ projects: { '/work': { hasTrustDialogAccepted: true } } })],
    ])
    expect((await startsPane(files)).tab).toBe(false)
    expect((await startsPane(files, { CLAUDE_CONFIG_DIR: '/cfg' })).tab).toBe(true)
  })

  test('"trust": null in config.json turns the preflight off', async () => {
    const files = new Map([['/home/u/.claude.json', JSON.stringify({ projects: {} })]])
    const r = await startsPane(files)
    expect(r.text).toContain('"trust": null')
    expect((await startsPane(files, {}, { ...claudeConfig, agents: { claude: { trust: null } } })).tab).toBe(true)
  })
})

describe('dispatch to a subagent profile without a subagent host', () => {
  test('refuses instead of starting nothing', async () => {
    const host = fakeHost({
      assets: { agents: AGENTS, config: CONFIG },
      lead: { pane: 'w1:p1', session: null },
    })
    const saved = { $: rt.$, paths: rt.paths, cfg: rt.cfg, paneSeen: rt.paneSeen, wakeGuards: rt.wakeGuards, watchers: rt.watchers, options: rt.options }
    rt.$ = host as never
    rt.paths = new Paths('/work', '/work/.omh')
    rt.cfg = null
    rt.paneSeen = new Map()
    rt.wakeGuards = new Map()
    rt.watchers = new Map()
    rt.options = optionsOf({})
    try {
      const result = await dispatch({ task: 'scout-auth', intent: 'explore', rationale: 'look it up', brief: 'Find the session check.' })
      expect(result.ok).toBe(false)
      expect(result.text).toContain('subagents are not available on this host; use a profile that runs in a pane')
      expect('subagent' in host).toBe(false)
    } finally {
      Object.assign(rt, saved)
    }
  })
})
