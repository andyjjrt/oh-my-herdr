import { describe, expect, test } from 'bun:test'
import { placement, tabId } from '../hc'
import { arrangeGrid, gridReady, gridRoot } from '../hc-grid'
import { fakeHost } from '../testing/fake-host'

type Node = any
const pane = (t: string, weight?: number): Node => ({ type: 'block', id: `adopt:p:${t}`, content: { terminal: t }, ...(weight !== undefined && { size: { weight } }) })
const tabOf = (...children: Node[]): Node => ({ id: 'tb', name: '', root: { type: 'row', id: 'tb', children } })

/** What the app does for a new labelled terminal: split the last pane to the right, in half. */
function adopt(tab: Node, t: string): void {
  let parent = tab.root
  while (parent.children.at(-1).children) parent = parent.children.at(-1)
  const last = parent.children.at(-1)
  if (parent.type === 'row') {
    const half = (last.size?.weight ?? 1) / 2
    last.size = { weight: half }
    parent.children.push(pane(t, half))
  } else {
    const { size, ...old } = last
    parent.children[parent.children.length - 1] = { type: 'row', id: `adopt:s:${t}`, children: [old, pane(t)], ...(size && { size }) }
  }
}
/** Columns of terminal names; fails on any leftover share, so every cell is even. */
const shape = (root: Node): string[][] =>
  root.children.map((c: Node) => {
    expect(JSON.stringify(c)).not.toContain('size')
    return c.type === 'column' ? c.children.map((x: Node) => x.content.terminal) : [c.content.terminal]
  })

describe('gridRoot', () => {
  test('workers added one by one, as the app adds them, stay an even grid and keep their places', () => {
    const tab = tabOf(pane('a'))
    const steps: string[][][] = []
    for (const t of ['b', 'c', 'd', 'e', 'f']) {
      adopt(tab, t)
      tab.root = gridRoot(tab)
      steps.push(shape(tab.root))
    }
    expect(steps).toEqual([
      [['a'], ['b']],
      [['a'], ['b', 'c']],
      [['a', 'd'], ['b', 'c']],
      [['a', 'd'], ['b', 'c'], ['e']],
      [['a', 'd'], ['b', 'c'], ['e', 'f']],
    ])
  })

  test('a row the app made of several workers becomes a grid', () => {
    expect(shape(gridRoot(tabOf(pane('a', 0.5), pane('b', 0.25), pane('c', 0.25)))!)).toEqual([['a'], ['b', 'c']])
    expect(shape(gridRoot(tabOf(pane('a', 0.5), pane('b', 0.25), pane('c', 0.125), pane('d', 0.125)))!)).toEqual([['a', 'd'], ['b', 'c']])
  })

  test('a tab the user changed, or a format it does not know, is left alone', () => {
    const own = { type: 'block', id: 'p0123', content: { terminal: 'x' } }
    expect(gridRoot(tabOf(pane('a', 0.6171), pane('b', 0.3829)))).toBeNull() // dragged divider
    expect(gridRoot(tabOf(pane('a'), own))).toBeNull() // a pane of their own
    expect(gridRoot(tabOf(pane('a'), { type: 'column', id: 'c0123', children: [pane('b'), pane('c')] }))).toBeNull() // their split
    expect(gridRoot(tabOf(pane('a'), { ...pane('b'), title: 'mine' }))).toBeNull()
    expect(gridRoot(tabOf(pane('a'), { type: 'grid', id: 'g' }))).toBeNull()
    expect(gridRoot({ id: 'tb', layout: {} })).toBeNull()
  })
})

/** An hc with the app's document behind `hc connect`; `onSet` runs before a write is checked. */
function docHost(doc: { value: Node; version: number }, onSet: () => void = () => {}, more: (argv: readonly string[]) => Node = () => undefined) {
  let sets = 0
  const $ = fakeHost({
    process: async (argv: readonly string[], init?: Node) => {
      if (argv[0] === 'sleep') return undefined
      if (argv[1] !== 'connect') return more(argv)
      const { method, params } = JSON.parse(String(init?.stdin))
      const reply = (v: Node) => ({ exitCode: 0, stdout: `${JSON.stringify({ jsonrpc: '2.0', id: 1, ...v })}\n`, stderr: '' })
      if (method === 'doc.get') return reply({ result: structuredClone(doc) })
      sets++
      onSet()
      if (params.version !== doc.version) return reply({ error: { code: -32000, message: 'conflict', data: { kind: 'conflict' } } })
      doc.value = params.value
      doc.version++
      return reply({ result: { version: doc.version } })
    },
  } as Node)
  return { $, sets: () => sets }
}

describe('arrangeGrid', () => {
  const other = { id: 'sp0', name: 'mine', folder: '/x', later: { n: 1 }, tabs: [tabOf({ type: 'block', id: 'p1', content: { terminal: 'z' }, size: { weight: 0.9999997615814208 } })] }
  other.tabs[0].id = 'tb0'
  const make = () => ({ value: { spaces: [structuredClone(other), { id: 'sp', tabs: [tabOf(pane('a', 0.5), pane('b', 0.25), pane('c', 0.25))] }] } as Node, version: 7 })

  test('changes that tab only', async () => {
    const doc = make()
    const { $ } = docHost(doc)
    expect(await arrangeGrid($, 'tb', 'c')).toBe(true)
    expect(shape(doc.value.spaces[1].tabs[0].root)).toEqual([['a'], ['b', 'c']])
    expect(doc.value.spaces[0]).toEqual(other)
  })

  test('an edit made meanwhile is kept: the write is refused and done again on top of it', async () => {
    const doc = make()
    let once = true
    const h = docHost(doc, () => {
      if (!once) return
      once = false
      doc.value.spaces[0].name = 'renamed'
      doc.version++
    })
    expect(await arrangeGrid(h.$, 'tb', 'c')).toBe(true)
    expect(h.sets()).toBe(2)
    expect(doc.value.spaces[0].name).toBe('renamed')
    expect(shape(doc.value.spaces[1].tabs[0].root)).toEqual([['a'], ['b', 'c']])
  })

  test('writes nothing when the pane never shows, the tab is the user\'s, or hc has no document', async () => {
    const doc = make()
    const h = docHost(doc)
    expect(await arrangeGrid(h.$, 'tb', 'nope', 0)).toBe(false)
    doc.value.spaces[1].tabs[0].root.children[0].size.weight = 0.61
    expect(await arrangeGrid(h.$, 'tb', 'c')).toBe(false)
    expect(await gridReady(h.$, 'tb', 2)).toBe(false)
    expect(h.sets()).toBe(0)
    expect(await arrangeGrid(fakeHost({ process: async () => ({ exitCode: 1, stdout: '', stderr: 'no' }) } as Node), 'tb', 'c')).toBe(false)
  })
})

test('placement: a third worker joins the tab only with the grid on and a tab omh may arrange', async () => {
  const tab = tabId('/repo', 1)
  const doc = { value: { spaces: [{ id: 'sp1', tabs: [{ ...tabOf(pane('a', 0.5), pane('b', 0.5)), id: tab }] }] } as Node, version: 1 }
  const json = (v: unknown) => ({ exitCode: 0, stdout: JSON.stringify(v), stderr: '' })
  const { $ } = docHost(doc, undefined, argv => {
    if (argv[1] === 'get') return json({ address: 't1', labels: { 'herdr.space': 'sp1' } })
    if (argv[1] === 'ls') return json({ terminals: argv.includes(`herdr.tab=${tab}`) ? [{}, {}] : [] })
    return undefined
  })
  const at = async (grid: boolean, maxPanes = 4) => (await placement($, { cfg: { notify: false, panes: 'tab', grid }, root: '/repo', lead: 't1', maxPanes }))['herdr.tab']
  expect(await at(true)).toBe(tab)
  expect(await at(true, 2)).toBe(tabId('/repo', 2))
  expect(await at(false)).toBe(tabId('/repo', 2))
  doc.value.spaces[0].tabs[0].root.children[0].size.weight = 0.7
  expect(await at(true)).toBe(tabId('/repo', 2))
})
