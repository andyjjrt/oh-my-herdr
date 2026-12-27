// The Herdr app mod run against stand-ins for the app's modules: it reads a run, draws every row and
// its clicks do what they say. How it looks, and `herdr-app check`, need the app itself.

import { expect, mock, test } from 'bun:test'
import { join } from 'node:path'

type El = { calls: [string, any[]][] }
/** An element that takes any builder call; `when` runs its branch, as the app does. */
const element = (): any => {
  const calls: El['calls'] = []
  const el: any = new Proxy({ calls }, {
    get: (o, name: string) =>
      name === 'calls' ? o.calls : (...args: any[]) => {
        if (name === 'when') return args[0] ? args[1](el) : el
        if (name === 'hover') args[0](element())
        calls.push([name, args])
        return el
      },
  })
  return el
}
const walk = (e: any): El[] => (e?.calls ? [e, ...e.calls.flatMap(([n, a]: [string, any[]]) => (n === 'child' ? walk(a[0]) : n === 'children' ? a[0].flatMap(walk) : []))] : [])
const texts = (e: any) => walk(e).flatMap(x => x.calls.filter(([n, a]) => n === 'child' && typeof a[0] === 'string').map(([, a]) => a[0] as string))
const byId = (e: any, id: string) => walk(e).find(x => x.calls.some(([n, a]) => n === 'id' && a[0] === id))!
const click = (e: any, id: string) => byId(e, id).calls.find(([n]) => n === 'on_click')![1][0]({}, cx)

const task = (id: string, ...deps: string[]) => ({ id, title: `do ${id}`, intent: 'implement', category: 'x', owns: [], deps })
const plan = { goal: 'ship it', waves: [{ id: 1, gate: 'ok', tasks: [task('A'), task('B')] }, { id: 2, gate: 'ok', tasks: [task('C', 'A', 'B')] }] }
const part = (name: string, v: unknown) => `\x1e${name}\n${typeof v === 'string' ? v : JSON.stringify(v)}\n`
const answer = (cwd: string, run: string) => cwd !== '/p' ? '' :
  part('root', '/p') + part('runs', '0 r1\n0 r2') + (run ? part('results', '') + part(`runs/${run}/plan.json`, plan) + part(`runs/${run}/A/dispatch.json`, { worker: 'w', dispatchedAt: 0 }) + part('agents/w.json', { name: 'w', pane: 'hc:t7', run: 'r1', task: 'A' }) : '')

const ran: [string, any][] = []
const execs: any[] = []
let pending: Promise<unknown>[] = []
let focus = 'graph'
let shown = true
let known = [{ address: 'mini/t7' }]
let tick: (cx: any) => void
const cx: any = { notify() {}, spawn: (f: any) => void pending.push(f(cx)), timer: { every: (_ms: number, f: any) => void (tick = f) } }
const settle = async () => { while (pending.length > 0) await Promise.all(pending.splice(0)) }

mock.module('gpui-kit', () => ({ View: class {}, div: element }))
mock.module('gpui-base', () => ({ h_flex: element, v_flex: element }))
mock.module('herdr', () => ({
  agents: () => known,
  checking: () => false,
  exec: async (cmd: string, args: string[], options: any) => (execs.push([cmd, args.slice(2), options]), { code: 0, stdout: answer(args.at(-2)!, args.at(-1)!), stderr: '' }),
  focused: () => ({ pane: focus }),
  panes: () => [{ pane: 'p0', tab: 'other', cwd: '/other-space' }, { pane: 'p1', tab: 'tab1', cwd: '/q' }, { pane: 'p2', tab: 'tab2', cwd: '/p' }, { pane: 'graph', tab: 'tab2', cwd: null }],
  notify: (n: any) => ran.push(['notify', n]),
  run: (name: string, args: any) => ran.push([name, args]),
  // Made in ~; the project is where its second tab's terminal went since.
  settings: () => ({ zoom: 2 }),
  spaces: () => shown ? [{ id: 's1', active: true, folder: '/home', machine: 'mini', tabs: [{ id: 'tab1', active: false }, { id: 'tab2', active: true }] }] : [],
  theme: () => new Proxy({}, { get: (_, k) => String(k) }),
  window: () => null,
}))

test('the mod reads the shown space on its machine, draws the run, and goes to a worker', async () => {
  const { default: Graph } = await import(join(import.meta.dir, '../app/mods/omh-graph/main.js'))
  const view = new Graph()
  view.init({}, cx)
  expect(texts(view.render())).toEqual(['Reading .omh…'])
  await settle()
  expect(execs[0]).toEqual(['sh', ['sh', '/p', ''], { on: 'mini', timeout: 20000 }])

  let drawn = view.render()
  const lines = texts(drawn)
  for (const s of ['ship it', 'r1 · 0/3 closed', '1/2', 'W1', 'W2', 'A', 'do A', 'do B', 'do C', 'idle']) expect(lines).toContain(s)
  expect(lines.some(s => s.startsWith('running · '))).toBe(true)

  // Boxes: 0 A, 1 B, 2 C. A is selected already, so a click goes to its worker.
  click(drawn, 'task-0')
  expect(ran.pop()).toEqual(['agent.focus', { terminal: 'mini/t7' }])
  known = []
  click(drawn, 'task-0')
  expect(ran.pop()).toEqual(['terminal.peek', { terminal: 'mini/t7' }])

  click(drawn, 'task-2')
  expect(ran).toEqual([])
  drawn = view.render()
  expect(texts(drawn)).toContain('waiting for A, B')
  click(drawn, 'task-2')
  expect(ran.pop()![0]).toBe('notify')

  click(drawn, 'next-run')
  await settle()
  expect(texts(view.render())).toContain('r2 · 0/3 closed')
})

test('the run stays when the focus moves to the graph, and while the app knows no space', async () => {
  const { default: Graph } = await import(join(import.meta.dir, '../app/mods/omh-graph/main.js'))
  const view = new Graph()
  const looked = async () => { execs.length = 0; tick(cx); await settle(); return execs.map(([, args]) => args[1]) }
  focus = 'p2'
  view.init({}, cx)
  await settle()
  for (const pane of ['p2', 'graph']) {
    focus = pane
    expect(await looked()).toEqual(['/p'])
    expect(texts(view.render())).toContain('ship it')
  }
  // A focused terminal in another project comes first, and is still the one after a click on the graph.
  focus = 'p1'
  expect(await looked()).toEqual(['/q', '/p'])
  focus = 'graph'
  expect((await looked())[0]).toBe('/q')
  expect(texts(view.render())).toContain('ship it')

  shown = false
  expect(await looked()).toEqual([])
  expect(texts(view.render())).toContain('ship it')
  shown = true
})

test('the graph is laid out for the width of the pane', async () => {
  const { default: Graph } = await import(join(import.meta.dir, '../app/mods/omh-graph/main.js'))
  const view = new Graph()
  view.init({}, cx)
  await settle()
  const boxWidth = () => byId(view.render(), 'task-0').calls.find(([n]) => n === 'w')![1][0]
  const resize = byId(view.render(), 'root').calls.find(([n]) => n === 'on_size_change')![1][0]
  resize({ width: 2000, height: 900 }, cx)
  expect(boxWidth()).toBe(200)
  resize({ width: 640, height: 900 }, cx) // 320 px at zoom 2: two boxes, the gap, the margins
  expect(boxWidth()).toBe(125)
})
