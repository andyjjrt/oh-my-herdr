// Tests for the `worktree` config section: defaults, valid values, bad values, and expandHome.

import { describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { configProblems, expandHome, normalizeConfig, type WorktreeConfig } from '../config'

const AGENTS = { claude: { launch: 'herdr-kind', kind: 'claude', bin: 'claude' } }
const BASE_RAW = {
  profiles: { 'claude-sonnet': { agent: 'claude', family: 'claude', args: [] } },
  categories: { deep: ['claude-sonnet'] },
}
const DEFAULTS: WorktreeConfig = { onApprove: true, directory: '~/.herdr/worktrees', setup: null, leadCommand: null }

const withWorktree = (worktree: unknown) => normalizeConfig('/c.json', { ...BASE_RAW, worktree }, AGENTS)
const worktreeProblems = (worktree: unknown) => configProblems(withWorktree(worktree)).filter(p => p.includes('worktree'))

describe('worktree config defaults', () => {
  test('missing section gives the defaults and no problem', () => {
    const cfg = normalizeConfig('/c.json', BASE_RAW, AGENTS)
    expect(cfg.worktree).toEqual(DEFAULTS)
    expect(configProblems(cfg)).toEqual([])
  })

  test('empty section and null fields give the defaults and no problem', () => {
    for (const raw of [{}, { on_approve: undefined, directory: undefined, setup: null, lead_command: null }]) {
      const cfg = withWorktree(raw)
      expect(cfg.worktree).toEqual(DEFAULTS)
      expect(configProblems(cfg)).toEqual([])
    }
  })

  test('a set field keeps it and the others stay at their defaults', () => {
    const cfg = withWorktree({ on_approve: false })
    expect(cfg.worktree).toEqual({ ...DEFAULTS, onApprove: false })
    expect(configProblems(cfg)).toEqual([])
  })
})

describe('worktree config valid values', () => {
  test('reads every field and keeps directory as written', () => {
    const cfg = withWorktree({
      on_approve: false,
      directory: '~/worktrees/',
      setup: 'bun install',
      lead_command: ['claude', '--model', 'opus'],
    })
    expect(cfg.worktree).toEqual({
      onApprove: false,
      directory: '~/worktrees/',
      setup: 'bun install',
      leadCommand: ['claude', '--model', 'opus'],
    })
    expect(configProblems(cfg)).toEqual([])
  })

  test('accepts absolute, ~ and ~/ directories as written', () => {
    for (const dir of ['/', '/tmp/worktrees', '~', '~/wt', '~/.herdr/worktrees']) {
      const cfg = withWorktree({ directory: dir })
      expect(cfg.worktree.directory).toBe(dir)
      expect(configProblems(cfg)).toEqual([])
    }
  })

  test('the default config asset has the section with defaults', async () => {
    const assets = join(import.meta.dir, '../../skills/oh-my-herdr/assets')
    const raw = JSON.parse(await readFile(join(assets, 'config.default.json'), 'utf8')) as unknown
    const agents = JSON.parse(await readFile(join(assets, 'agents.json'), 'utf8')) as unknown
    const cfg = normalizeConfig('/default.json', raw, agents)
    expect(cfg.worktree).toEqual(DEFAULTS)
    expect(configProblems(cfg)).toEqual([])
  })
})

describe('worktree config wrong types fall back to defaults and are reported', () => {
  test('wrong section type', () => {
    for (const bad of [null, 'yes', 42, true, []]) {
      const cfg = withWorktree(bad)
      expect(cfg.worktree).toEqual(DEFAULTS)
      expect(worktreeProblems(bad).some(p => p.includes('worktree'))).toBe(true)
    }
  })

  test('wrong on_approve type', () => {
    for (const bad of ['yes', 1, 0, null, []]) {
      const cfg = withWorktree({ on_approve: bad })
      expect(cfg.worktree).toEqual(DEFAULTS)
      expect(worktreeProblems({ on_approve: bad }).some(p => p.includes('worktree.on_approve'))).toBe(true)
    }
  })

  test('wrong directory type', () => {
    for (const bad of [42, null, true, [], {}]) {
      const cfg = withWorktree({ directory: bad })
      expect(cfg.worktree).toEqual(DEFAULTS)
      expect(worktreeProblems({ directory: bad }).some(p => p.includes('worktree.directory'))).toBe(true)
    }
  })

  test('wrong setup type', () => {
    for (const bad of [42, true, [], {}]) {
      const cfg = withWorktree({ setup: bad })
      expect(cfg.worktree).toEqual(DEFAULTS)
      expect(worktreeProblems({ setup: bad }).some(p => p.includes('worktree.setup'))).toBe(true)
    }
  })

  test('wrong lead_command type', () => {
    for (const bad of ['claude', 42, true, {}, [], ['claude', 1], [{}], ['']]) {
      const cfg = withWorktree({ lead_command: bad })
      expect(cfg.worktree).toEqual(DEFAULTS)
      expect(worktreeProblems({ lead_command: bad }).some(p => p.includes('worktree.lead_command'))).toBe(true)
    }
  })

  test('a bad value does not discard the good ones beside it', () => {
    const cfg = withWorktree({ on_approve: false, setup: 7, directory: '/tmp/wt' })
    expect(cfg.worktree).toEqual({ ...DEFAULTS, onApprove: false, directory: '/tmp/wt' })
    const problems = worktreeProblems({ on_approve: false, setup: 7, directory: '/tmp/wt' })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('worktree.setup')
  })

  test('every bad field is reported together', () => {
    const raw = { on_approve: 'no', directory: 'relative/wt', setup: 3, lead_command: 'claude' }
    expect(worktreeProblems(raw)).toHaveLength(4)
    expect(withWorktree(raw).worktree).toEqual(DEFAULTS)
  })
})

describe('worktree directory validity', () => {
  test('relative paths fall back to the default and are reported', () => {
    for (const bad of ['relative/path', './worktrees', '../worktrees', '~foo', '', ' /tmp/wt', 'C:\\worktrees']) {
      const cfg = withWorktree({ directory: bad })
      expect(cfg.worktree.directory).toBe(DEFAULTS.directory)
      expect(worktreeProblems({ directory: bad }).some(p => p.includes('worktree.directory'))).toBe(true)
    }
  })

  test('a valid path beside an invalid one is still a problem only for the bad field', () => {
    const cfg = withWorktree({ directory: '/tmp/wt', setup: [] })
    expect(cfg.worktree.directory).toBe('/tmp/wt')
    const problems = worktreeProblems({ directory: '/tmp/wt', setup: [] })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('worktree.setup')
  })
})

describe('expandHome', () => {
  test('expands ~ and ~/ with the given home', () => {
    expect(expandHome('~/.herdr/worktrees', '/home/u')).toBe('/home/u/.herdr/worktrees')
    expect(expandHome('~/worktrees', '/home/u')).toBe('/home/u/worktrees')
    expect(expandHome('~', '/home/u')).toBe('/home/u')
    expect(expandHome('~/', '/home/u')).toBe('/home/u')
  })

  test('removes trailing slashes everywhere', () => {
    expect(expandHome('~/a/b//', '/home/u/')).toBe('/home/u/a/b')
    expect(expandHome('/abs/dir/', '/home/u')).toBe('/abs/dir')
    expect(expandHome('/', '/home/u')).toBe('/')
    expect(expandHome('~', '/')).toBe('/')
    expect(expandHome('~/x', '/')).toBe('/x')
  })

  test('expands the default directory', () => {
    const cfg = normalizeConfig('/c.json', BASE_RAW, AGENTS)
    expect(expandHome(cfg.worktree.directory, '/Users/me')).toBe('/Users/me/.herdr/worktrees')
  })
})
