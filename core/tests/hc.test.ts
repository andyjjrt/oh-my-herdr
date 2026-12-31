// The herdr-core (hc) backend's pure parts: status parsing, pane ids, argv and layout.
// The same cases through the Claude Code mod stay in claudecode/tests/hc.test.ts.

import { describe, expect, test } from 'bun:test'

import { resolveBackend, watchArgv } from '../backend'
import { backendSettingOf } from '../actions'
import { normalizeConfig } from '../config'
import { optionsOf, rt } from '../runtime'
import { fakeHost } from '../testing/fake-host'
import { hcAddress, hcPane, hcRun, inPlacingOrder, isHcPane, leadTabId, pathKey, placement, runArgs, spaceId, statusOfTerminal, tabId } from '../hc'

describe('hc: pure parts', () => {
  test('a terminal reads as the state machine expects', () => {
    expect(statusOfTerminal({ state: 'live', status: { app: 'some-app', state: 'working' } })).toBe('working')
    expect(statusOfTerminal({ state: 'live', status: { state: 'done' } })).toBe('done')
    expect(statusOfTerminal({ state: 'live', status: { state: 'blocked', kind: 'permission' } })).toBe('blocked')
    expect(statusOfTerminal({ state: 'live', status: { state: 'error' } })).toBe('blocked')
    expect(statusOfTerminal({ state: 'live', status: { state: 'thinking' } })).toBe('unknown')
    expect(statusOfTerminal({ state: 'live', status: null })).toBe('none')
    expect(statusOfTerminal({ state: 'finished', status: { state: 'idle' } })).toBe('gone')
  })

  test('pane ids carry the backend', () => {
    expect(hcPane('t7')).toBe('hc:t7')
    expect(isHcPane('hc:box/t7')).toBe(true)
    expect(isHcPane('w1:p3')).toBe(false)
    expect(hcAddress('hc:box/t7')).toBe('box/t7')
    expect(watchArgv('/w.py', 'hc:t7', 'a')).toEqual(['python3', '-I', '/w.py', '--backend', 'hc', '--pane', 't7', '--name', 'a'])
    expect(watchArgv('/w.py', 'w1:p3', 'a')).toEqual(['python3', '-I', '/w.py', '--pane', 'w1:p3', '--name', 'a'])
  })

  test('the backend: auto picks herdr inside herdr, hc elsewhere; herdr outside herdr is an error', () => {
    expect(resolveBackend('auto', { inHerdr: true, inHc: false })).toEqual({ kind: 'herdr' })
    expect(resolveBackend('auto', { inHerdr: false, inHc: true })).toEqual({ kind: 'hc' })
    expect(resolveBackend('hc', { inHerdr: true, inHc: false })).toEqual({ kind: 'hc' })
    expect('error' in resolveBackend('herdr', { inHerdr: false, inHc: true })).toBe(true)
  })

  test('hc run: in the background, outliving the lead, quiet, with env and labels before the program', () => {
    const a = runArgs({ name: 'fix', cwd: '/work', argv: ['claude', '--model', 'opus'], env: { PATH: '/bin', OMH_ROLE: 'worker' }, labels: { 'omh.worker': 'fix' }, notify: false }, true)
    expect(a).toEqual(['--bg', '--outlive-parent', '--no-notify', '--cwd', '/work', '--name', 'omh-fix', '--label', 'omh.worker=fix', '--', 'env', 'PATH=/bin', 'OMH_ROLE=worker', 'claude', '--model', 'opus'])
    const b = runArgs({ name: 'x'.repeat(40), cwd: '/w', argv: ['pi'], env: {}, labels: {}, notify: true }, true)
    expect(b).not.toContain('--no-notify')
    expect(b[b.indexOf('--name') + 1]!.length).toBe(32)
    expect(runArgs({ name: 'fix', cwd: '/w', argv: ['pi'], env: {}, labels: {}, notify: true }, false)).not.toContain('--name')
    // With a tab of its own in the Herdr app it has no parent, unless hc is to type notes into it.
    const tab = { name: 'fix', cwd: '/w', argv: ['pi'], env: {}, labels: { 'herdr.space': 's', 'herdr.tab': 't' } }
    expect(runArgs({ ...tab, notify: false }, true)).toContain('--no-parent')
    expect(runArgs({ ...tab, notify: true }, true)).not.toContain('--no-parent')
    expect(a).not.toContain('--no-parent')
    const c = runArgs({ name: 'lead-r1', cwd: '/wt', argv: ['claude'], env: { OMH_RUN: 'r1' }, unset: ['OMH_ROLE'], labels: { 'omh.lead': 'r1' }, notify: false }, true)
    expect(c).toEqual(['--bg', '--outlive-parent', '--no-notify', '--cwd', '/wt', '--name', 'omh-lead-r1', '--label', 'omh.lead=r1', '--', 'env', '-u', 'OMH_ROLE', 'OMH_RUN=r1', 'claude'])
  })

  test('omh tabs and spaces are deterministic per project path', () => {
    expect(pathKey('/a')).toBe(pathKey('/a'))
    expect(pathKey('/a')).not.toBe(pathKey('/b'))
    expect(tabId('/a', 2)).toBe(`tbomh${pathKey('/a')}w2`)
    expect(spaceId('/a')).toBe(`spomh${pathKey('/a')}`)
    expect(leadTabId('/a')).toBe(`tbomh${pathKey('/a')}l`)
    expect(spaceId('/a')).not.toBe(spaceId('/b'))
    expect(leadTabId('/a')).not.toBe(tabId('/a', 1))
  })

  test('config: backend defaults to auto, hc to quiet tabs', () => {
    const d = normalizeConfig('/c.json', {}, {})
    expect(d.backend).toBe('auto')
    expect(d.hc).toEqual({ notify: false, panes: 'tab', grid: true })
    expect(normalizeConfig('/c.json', { hc: { grid: false } }, {}).hc.grid).toBe(false)
    const c = normalizeConfig('/c.json', { backend: 'hc', hc: { notify: true, panes: 'none' } }, {})
    expect(c.backend).toBe('hc')
    expect(c.hc).toEqual({ notify: true, panes: 'none', grid: true })
    expect(normalizeConfig('/c.json', { backend: 'tmux' }, {}).backend).toBe('auto')
  })

  test('backend: the plugin option applies unless config.json names one', () => {
    const saved = rt.options
    try {
      expect(optionsOf({}).backend).toBe('auto')
      expect(optionsOf({ backend: 'tmux' }).backend).toBe('auto')
      rt.options = optionsOf({ backend: 'hc' })
      expect(backendSettingOf(normalizeConfig('/c.json', {}, {}))).toBe('hc')
      expect(backendSettingOf(normalizeConfig('/c.json', { backend: 'auto' }, {}))).toBe('hc')
      expect(backendSettingOf(normalizeConfig('/c.json', { backend: 'herdr' }, {}))).toBe('herdr')
    } finally {
      rt.options = saved
    }
  })
})

describe('panes in Herdr app tabs', () => {
  test('workers started at once fill tabs two by two, never more', async () => {
    const tabs: string[] = []
    const json = (v: unknown) => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: '' })
    const $ = fakeHost({
      process: async argv => {
        await Promise.resolve()
        if (argv[1] === 'get') return json({ address: 't1', labels: { 'herdr.space': 'sp1' } })
        if (argv[1] === 'ls') return json({ terminals: tabs.filter(t => argv.includes(`herdr.tab=${t}`)).map(() => ({})) })
        if (argv[1] === 'run') {
          tabs.push(argv.find(a => a.startsWith('herdr.tab='))!.slice('herdr.tab='.length))
          return json({ address: `t${tabs.length + 1}` })
        }
        return undefined
      },
    })
    const start = (maxPanes: number) =>
      inPlacingOrder(async () => {
        const labels = await placement($, { cfg: { notify: false, panes: 'tab', grid: false }, root: '/repo', lead: 't1', maxPanes })
        return hcRun($, { name: 'w', cwd: '/repo', argv: ['claude'], env: {}, labels, notify: false })
      })
    await Promise.all([start(4), start(4), start(4), start(4), start(4)])
    expect(tabs).toEqual([1, 1, 2, 2, 3].map(n => tabId('/repo', n)))
    // A smaller limit still holds, and a failed start does not hold up the next.
    await inPlacingOrder(async () => { throw new Error('no') }).catch(() => undefined)
    await start(1)
    expect(tabs.at(-1)).toBe(tabId('/repo', 4))
  })
})
