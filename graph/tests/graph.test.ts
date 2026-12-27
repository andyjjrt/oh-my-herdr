// The task graph: lanes, what is read from .omh/, the viewer both views share, and one terminal screen.

import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

import * as bundle from '../app/mods/omh-graph/core.js'
import { directDeps, layoutDag, type LoadedRun, nextNode, parseRun, readParts, runIds, type Shell, tasksOf, Viewer } from '../core'
import { cut, dagOf, frame, SIZE } from '../tui/frame'
import type { OmhRunView } from '../../core/types'

type Spec = [id: string, ...deps: string[]][][]

function runOf(waves: Spec): LoadedRun {
  const view: OmhRunView = {
    id: 'r', dir: '/x', goal: 'g', current: 1,
    waves: waves.map((tasks, i) => ({ id: i + 1, gate: 'ok', gatePassed: false, tasks: tasks.map(([id]) => ({ id, title: '', category: 'quick', status: 'pending', worker: null, profile: null, note: null })) })),
  }
  return { view, tasks: new Map(waves.flat().map(([id, ...deps]) => [id, { id, deps }])) as unknown as LoadedRun['tasks'] }
}
/** The graph as a terminal shows it, without the header and the waves' numbers. */
const graph = (waves: Spec, width = 44): string[] =>
  frame({ run: runOf(waves), selected: null, width, height: Infinity, now: 0, place: null }).slice(3).map(l => stripVTControlCharacters(l).slice(4).trimEnd())

/** Follows the drawn lines down from every box, as a reader does: what each task leads to. */
function readEdges(lines: string[], ids: string[]): string[] {
  const at = (x: number, y: number) => lines[y]?.[x] ?? ' '
  const SIDES: Record<string, string> = { '│': 'ud', '─': 'lr', '╯': 'ul', '╮': 'dl', '╰': 'ur', '╭': 'dr', '┤': 'udl', '├': 'udr', '┬': 'dlr', '┴': 'ulr', '┼': 'udlr' }
  const nameBelow = (x: number, y: number) => ids.find(id => new RegExp(`│ ${id} +│`).test(lines[y + 2]!.slice(lines[y + 1]!.lastIndexOf('╭', x))) && lines[y + 2]!.indexOf(` ${id} `) < x + 16 && lines[y + 2]!.indexOf(` ${id} `) >= lines[y + 1]!.lastIndexOf('╭', x))
  const found = new Set<string>()
  for (const id of ids) {
    const row = lines.findIndex(l => l.includes(`│ ${id} `))
    const left = lines[row]!.indexOf(`│ ${id} `)
    const x0 = lines[row + 2]!.indexOf('┬', left)
    if (x0 < 0 || x0 > lines[row + 2]!.indexOf('╯', left)) continue
    const seen = new Set<string>()
    const go = (x: number, y: number, came: 'u' | 'l' | 'r') => {
      if (seen.has(`${x},${y},${came}`)) return
      seen.add(`${x},${y},${came}`)
      const ch = at(x, y)
      if (ch === '▼') return void found.add(`${id}>${nameBelow(x, y)}`)
      const sides = ch === '│' && came !== 'u' ? 'lr' : (SIDES[ch] ?? '') // a line passing over another
      if (!sides.includes(came)) throw new Error(`broken line at ${x},${y} '${ch}'\n${lines.join('\n')}`)
      if (sides.includes('d')) go(x, y + 1, 'u')
      if (sides.includes('l') && came !== 'l') go(x - 1, y, 'r')
      if (sides.includes('r') && came !== 'r') go(x + 1, y, 'l')
    }
    go(x0, row + 3, 'u')
  }
  return [...found].sort()
}

describe('graph', () => {
  test('fan-in, then fan-out; implied dependencies are left out', () => {
    expect(graph([[['T1'], ['T2']], [['T3', 'T1', 'T2']], [['T4', 'T3'], ['T5', 'T1', 'T2', 'T3']]])).toEqual([
      '╭─────────────────╮  ╭─────────────────╮',
      '│ T1              │  │ T2              │',
      '│ ○ idle          │  │ ○ idle          │',
      '╰────────┬────────╯  ╰────────┬────────╯',
      '         ╰──────────┬─────────╯',
      '                    ▼',
      '           ╭─────────────────╮',
      '           │ T3              │',
      '           │ ○ idle          │',
      '           ╰────────┬────────╯',
      '         ╭──────────┴─────────╮',
      '         ▼                    ▼',
      '╭─────────────────╮  ╭─────────────────╮',
      '│ T4              │  │ T5              │',
      '│ ○ idle          │  │ ○ idle          │',
      '╰─────────────────╯  ╰─────────────────╯',
    ])
  })

  test('a chain is straight, also beside a line that passes it', () => {
    const lines = graph([[['A']], [['B', 'A']], [['C', 'B']]])
    expect(new Set(lines.filter(l => l.includes('▼')).map(l => l.indexOf('▼'))).size).toBe(1)
    expect(lines.join('')).not.toMatch(/[╮╯][^│]*[╰╭]─*[▼]/)
  })

  test('the lines say what the plan says, whatever its shape', () => {
    let seed = 7
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    for (let k = 0; k < 1500; k++) {
      let n = 0
      const waves: Spec = []
      for (let w = 0, depth = 2 + rnd(4); w < depth; w++) {
        const before = waves.flat().map(t => t[0])
        waves.push(Array.from({ length: 1 + rnd(4) }, () => [`t${n++}`, ...before.filter(() => rnd(3) === 0)] as [string, ...string[]]))
      }
      const all = waves.flat()
      const want = [...directDeps(all.map(t => t[0]), new Map(all.map(([id, ...d]) => [id, d])))].flatMap(([id, ds]) => ds.map(d => `${d}>${id}`)).sort()
      const lines = graph(waves, 40 + rnd(80))
      expect([lines.join('\n'), readEdges(lines, all.map(t => t[0]))]).toEqual([lines.join('\n'), want])
    }
  })

  test('boxes never overlap and stay inside; the keys move between them', () => {
    const run = runOf([[['A'], ['B'], ['C']], [['D', 'A', 'C'], ['E', 'B']]])
    const dag = dagOf(run, 60)
    for (const a of dag.nodes) {
      expect(a.x >= 0 && a.x + a.w <= dag.width && a.y + a.h <= dag.height).toBe(true)
      for (const b of dag.nodes) if (a !== b && a.y === b.y) expect(a.x + a.w <= b.x || b.x + b.w <= a.x).toBe(true)
    }
    const row = dag.nodes.filter(n => n.y === 0).sort((a, b) => a.x - b.x).map(n => n.id)
    expect(nextNode(dag, row[0]!, 'right')).toBe(row[1]!)
    expect(nextNode(dag, row[0]!, 'left')).toBe(row[0]!)
    expect(nextNode(dag, nextNode(dag, 'A', 'down'), 'up')).not.toBe('D')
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
    // So is one with every gate passed, from before there was a finished.json.
    write(root, 'runs/e/gates.json', { passed: [1] })
    expect(runIds(await readParts(shell, root, null))[0]).toBe('e')
    write(root, 'runs/e/gates.json', { passed: [1, 2] })
    expect(runIds(await readParts(shell, root, null))[0]).toBe('c')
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
    v.select('B')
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
    const size = { ...SIZE, width: 60 }
    expect(bundle.layoutDag(theirs.view, deps, size)).toEqual(layoutDag(theirs.view, deps, size))
  })

  const screen = (r: LoadedRun, over = {}) => frame({ run: r, selected: 'D', width: 60, height: 40, now: 60_000, place: '1/2', ...over })

  test('a screen: states, the selected task and what it waits for', async () => {
    const text = screen(await load(project(base))).map(stripVTControlCharacters)
    expect(text[1]).toBe('r1 · 1/4 closed · run 1/2')
    expect(text.join('\n')).toMatch(/● running/)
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

  test('says when only the gate is left', async () => {
    const closed = Object.fromEntries(['A', 'B', 'C'].map(t => [`runs/r1/${t}/verified.json`, {}]))
    expect(screen(await load(project({ ...base, ...closed }))).join('\n')).toContain('waiting for gate 1: tests pass')
    expect(screen(await load(project(base))).join('\n')).not.toContain('waiting for gate')
  })

  test('a short pane scrolls to the selected task', async () => {
    const r = await load(project(base))
    expect(screen(r, { height: 6 }).map(stripVTControlCharacters).some(l => l.includes('D do D'))).toBe(true)
  })
})
