// The task graph: lanes, what is read from .omh/, the viewer both views share, and one terminal screen.

import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import * as bundle from '../app/mods/omh-graph/core.js'
import { directDeps, graphRows, laneText, type LoadedRun, parseRun, readParts, runIds, type Shell, tasksOf, Viewer } from '../core'
import { cut, frame } from '../tui/frame'
import type { OmhRunView } from '../../core/types'

type Spec = [id: string, ...deps: string[]][][]

function graph(waves: Spec): string[] {
  const run: OmhRunView = {
    id: 'r', dir: '/x', goal: 'g', current: 1,
    waves: waves.map((tasks, i) => ({ id: i + 1, gate: 'ok', gatePassed: false, tasks: tasks.map(([id]) => ({ id, title: id, category: 'quick', status: 'pending', worker: null, profile: null, note: null })) })),
  }
  const deps = new Map(waves.flat().map(([id, ...d]) => [id, d]))
  return graphRows(run, deps).map(r => `${laneText(r)} ${r.kind === 'task' ? r.task.id : r.kind === 'wave' ? `W${r.wave.id}` : ''}`.trimEnd())
}

describe('graph', () => {
  test('a chain is one straight lane', () => {
    expect(graph([[['A']], [['B', 'A']]])).toEqual(['  W1', '○ A', '│ W2', '○ B'])
  })

  test('fan-in, then fan-out, then fan-in; implied dependencies are left out', () => {
    expect(graph([[['T1'], ['T2']], [['T3', 'T1', 'T2']], [['T4', 'T3'], ['T5', 'T1', 'T2', 'T3']], [['T6', 'T3', 'T4', 'T5']]])).toEqual([
      '    W1', '○   T1', '│ ○ T2',
      '├─╯', '│   W2', '○   T3',
      '├─╮', '│ │ W3', '│ ○ T4', '○ │ T5',
      '├─╯', '│   W4', '○   T6',
    ])
  })

  test('a lane that is crossed but not joined stays a plain line', () => {
    expect(graph([[['A'], ['B'], ['C']], [['D', 'A', 'C'], ['E', 'B']]])).toEqual(['      W1', '○     A', '│ ○   B', '│ │ ○ C', '├─│─╯', '│ │   W2', '○ │   D', '  ○   E'])
  })

  test('tasks with no dependencies share the first column', () => {
    expect(graph([[['A'], ['B']]])).toEqual(['  W1', '○ A', '○ B'])
  })

  test('directDeps keeps only what no other dependency implies', () => {
    const deps = new Map([['A', []], ['B', ['A']], ['C', ['A', 'B', 'B', 'gone']]])
    expect(directDeps(['A', 'B', 'C'], deps).get('C')).toEqual(['B'])
  })
})

describe('reading .omh/', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })))

  /** A project outside git; OMH_DIR of the environment the tests run in is not used. */
  const shell: Shell = async (script, args) => execFileSync('sh', ['-c', script, 'sh', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } })

  let minute = 0
  function write(root: string, name: string, value: unknown): void {
    const path = join(root, '.omh', name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
    utimesSync(path, ++minute * 60, minute * 60) // written one after another
  }
  function project(files: Record<string, unknown>): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'omh graph-')))
    dirs.push(root)
    for (const [name, value] of Object.entries(files)) write(root, name, value)
    return root
  }
  const task = (id: string, ...deps: string[]) => ({ id, title: `do ${id}`, intent: 'implement', category: 'my-own', owns: [`src/${id}`], deps })
  const plan = { goal: 'ship it', waves: [{ id: 1, gate: 'tests pass', tasks: [task('A'), task('B'), task('C')] }, { id: 2, gate: 'review', tasks: [task('D', 'A', 'B')] }] }
  const dispatch = { worker: 'w', profile: 'p', dispatchedAt: 0, retries: 1, outcome: null }
  const base = {
    'runs/r1/plan.json': plan,
    'runs/r1/A/dispatch.json': dispatch, 'runs/r1/A/result.md': 'done', 'runs/r1/A/verified.json': { at: 120_000, quality: 'good' },
    'runs/r1/B/dispatch.json': dispatch, 'runs/r1/C/dispatch.json': dispatch,
    'agents/w-b.json': { name: 'w-b', pane: 'w1:p2', run: 'r1', task: 'B' },
  }
  const load = async (root: string) => {
    const r = parseRun(await readParts(shell, root, 'r1'), 'r1')
    if ('error' in r) throw new Error(r.error)
    return r
  }
  const statuses = (r: LoadedRun) => tasksOf(r).map(t => t.status)

  test('task states come from the files alone', async () => {
    const r = await load(project(base))
    // C was sent out but nobody holds it and it has no result.
    expect(statuses(r)).toEqual(['verified', 'working', 'alert', 'pending'])
    expect(r.tasks.get('B')!.pane).toBe('w1:p2')
  })

  test("the lead's status file adds what only it knows, but a closed task stays closed", async () => {
    const tasks = [{ id: 'A', status: 'working', note: null }, { id: 'B', status: 'blocked', note: 'permission prompt' }]
    expect(statuses(await load(project({ ...base, 'runs/r1/status.json': { run: 'r1', tasks } })))).toEqual(['verified', 'blocked', 'alert', 'pending'])
    // Another run's summary is not this run's state.
    expect(statuses(await load(project({ ...base, 'status.json': { run: 'other', tasks } })))[1]).toBe('working')
  })

  test('a broken plan.json is an error, not a crash', async () => {
    for (const bad of ['{', '3', { waves: [null] }]) {
      expect(parseRun(await readParts(shell, project({ 'runs/r1/plan.json': bad }), 'r1'), 'r1')).toHaveProperty('error')
    }
  })

  test('runs: the one led in this checkout, then open, then finished or closed, newest first; drafts are left out', async () => {
    const root = project({ 'runs/a/plan.json': plan, 'runs/a/closed.json': {}, 'runs/b/plan.json': plan, 'runs/c/plan.json': plan, 'runs/e/plan.json': plan, 'runs/d/draft.md': 'x' })
    write(root, 'runs/b/lead.json', { root })
    expect(runIds(await readParts(shell, root, null))).toEqual(['b', 'e', 'c', 'a'])
    // A finished run led here does not hide the ones still open.
    write(root, 'runs/b/finished.json', {})
    expect(runIds(await readParts(shell, root, null))).toEqual(['e', 'c', 'b', 'a'])
    expect(runIds(await readParts(shell, join(root, 'nowhere'), null))).toEqual([])
  })

  test('a linked worktree reads the main checkout and prefers the run led there', async () => {
    const root = project({ 'runs/a/plan.json': plan, 'runs/b/plan.json': plan })
    const tree = `${root}-tree`
    dirs.push(tree)
    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' })
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'x')
    git('worktree', 'add', '-q', '-b', 'tree', tree)
    write(root, 'runs/a/lead.json', { root: tree })
    expect(runIds(await readParts(shell, tree, null))).toEqual(['a', 'b'])
    expect(runIds(await readParts(shell, root, null))).toEqual(['b', 'a'])
  })

  test('the viewer follows the first run until the user picks one, and starts on the task that matters', async () => {
    const root = project({ ...base, 'runs/r2/plan.json': plan })
    const v = new Viewer()
    // The shown folder has no project: the next one is used.
    const cwds = [join(root, 'nowhere'), root]
    expect(await v.refresh(shell, cwds)).toBe(true)
    expect([v.id, v.selected]).toEqual(['r2', 'A'])
    expect(await v.refresh(shell, cwds)).toBe(false) // nothing new
    expect(await v.step(shell, cwds, 1)).toBe(true)
    expect([v.id, v.selected]).toEqual(['r1', 'C']) // C needs someone
    v.move(-1)
    write(root, 'runs/r3/plan.json', plan)
    expect(await v.refresh(shell, cwds)).toBe(true)
    expect([v.id, v.selected]).toEqual(['r1', 'B'])
    v.reset()
    await v.refresh(shell, cwds)
    expect(v.id).toBe('r3')
  })

  test('the viewer keeps the last picture while a machine cannot be reached', async () => {
    const root = project(base)
    const v = new Viewer()
    await v.refresh(shell, [root])
    expect(await v.refresh(() => Promise.reject(new Error('unreachable')), [root])).toBe(true)
    expect([v.error, v.run?.view.id]).toEqual(['unreachable', 'r1'])
    expect(await v.refresh(shell, [root])).toBe(true)
    expect(v.error).toBeNull()
  })

  test("the app mod's bundle reads and lays out the same", async () => {
    const root = project(base)
    const theirs = bundle.parseRun(await bundle.readParts(shell, root, 'r1'), 'r1')
    expect(theirs).toEqual(await load(root))
    const deps = new Map([['D', ['A', 'B']]])
    expect(bundle.graphRows(theirs.view, deps).map(bundle.laneText)).toEqual(graphRows(theirs.view, deps).map(laneText))
  })

  const screen = (r: LoadedRun, over = {}) => frame({ run: r, selected: 'D', width: 60, height: 40, now: 60_000, place: '1/2', ...over })

  test('a screen: states, the selected task and what it waits for', async () => {
    const text = screen(await load(project(base))).map(stripVTControlCharacters)
    expect(text[1]).toBe('r1 · 1/4 closed · run 1/2')
    expect(text).toContain('│ ●     B do B · 1m')
    expect(text).toContain('waiting for B')
    expect(text.at(-1)).toContain('q quit')
  })

  test('never wider or taller than the pane, and plan text cannot send escape codes', async () => {
    const wide = structuredClone(plan)
    wide.waves[0]!.tasks[0]!.title = '\x1b[2J這是一個很長的中文標題'.repeat(5)
    const r = await load(project({ ...base, 'runs/r1/plan.json': wide }))
    for (const [width, height] of [[60, 40], [24, 12], [8, 6], [3, 4]] as const) {
      const lines = screen(r, { width, height, selected: 'A' })
      expect(lines.length).toBeLessThanOrEqual(height)
      for (const l of lines) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(width)
      expect(lines.join('')).not.toContain('\x1b[2J')
    }
    expect(cut('中文字', 4)).toBe('中…')
  })

  test('a short pane scrolls to the selected task', async () => {
    const r = await load(project(base))
    expect(screen(r, { height: 6 }).map(stripVTControlCharacters).some(l => l.includes('D do D'))).toBe(true)
  })
})
