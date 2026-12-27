// The run's tasks as a graph: a box per task, one row per wave, and lines down from each task to the
// tasks that need it. Pure geometry in whole units (pixels in the app, characters in a terminal), so
// both views draw the same picture.
//
// Lines are straight pieces. Between two rows, the lines of tasks that lead to the same tasks share
// one horizontal piece; every other horizontal piece gets a track of its own, and every group of
// lines its own way into a task. So where lines meet they belong together, and where they only cross
// there is a `crossing`.

import type { OmhRunView } from '../../core/types'

export type Deps = ReadonlyMap<string, readonly string[]>

export type Size = {
  /** Width to fit into when it is possible with the narrowest boxes. */
  width: number
  minNode: number
  maxNode: number
  nodeHeight: number
  /** Between boxes of a row. */
  gap: number
  /** Width kept free for a line that passes a row on its way further down. */
  lane: number
  /** Between two ways into one task. */
  port: number
  /** From a box to the first horizontal piece, between horizontal pieces, and from the last one to the next box. */
  before: number
  track: number
  after: number
}

export type Edge = readonly [from: string, to: string]
export type DagNode = { id: string; x: number; y: number; w: number; h: number }
/** A piece of line from (x1, y1) to (x2, y2), right or down, and the dependencies it stands for. */
export type Line = { x1: number; y1: number; x2: number; y2: number; edges: Edge[] }
export type Dag = {
  width: number
  height: number
  /** The top of each wave's row. */
  waves: { id: number; y: number }[]
  nodes: DagNode[]
  lines: Line[]
  /** Where a line enters a task's box from above. */
  arrows: { x: number; y: number; to: string }[]
  /** A horizontal and a vertical piece pass here without being connected. */
  crossings: { x: number; y: number }[]
}

/**
 * Drop a dependency another one already implies (T3 needs T1 and T2, T2 needs T1: T1 is left out),
 * so the graph has only the lines it needs. `order` lists every task after its dependencies.
 */
export function directDeps(order: readonly string[], deps: Deps): Map<string, string[]> {
  const above = new Map<string, Set<string>>() // task → everything it needs, directly or not
  const out = new Map<string, string[]>()
  for (const id of order) {
    const own = [...new Set(deps.get(id) ?? [])].filter(d => above.has(d))
    out.set(id, own.filter(d => !own.some(o => above.get(o)!.has(d))))
    above.set(id, new Set(own.flatMap(d => [d, ...above.get(d)!])))
  }
  return out
}

/** A place in a row: a task, or a lane where the line of `task` passes on its way to `ends` further down. */
type Item = { task: string; box: boolean; ends: string[]; up: Item[]; down: Item[]; w: number; x: number }

export function layoutDag(run: OmhRunView, deps: Deps, size: Size): Dag {
  const order = run.waves.flatMap(w => w.tasks.map(t => t.id))
  const needs = directDeps(order, deps)
  const rows = arrange(run.waves.map(w => w.tasks.map(t => t.id)), needs)
  const width = place(rows, size)

  const out: Dag = { width, height: 0, waves: [], nodes: [], lines: [], arrows: [], crossings: [] }
  let y = 0
  rows.forEach((row, r) => {
    out.waves.push({ id: run.waves[r]!.id, y })
    for (const i of row) {
      if (i.box) out.nodes.push({ id: i.task, x: i.x, y, w: i.w, h: size.nodeHeight })
      else out.lines.push({ x1: centre(i), y1: y, x2: centre(i), y2: y + size.nodeHeight, edges: i.ends.map(e => [i.task, e]) })
    }
    y += size.nodeHeight
    out.height = y
    if (r < rows.length - 1) y = connect(row, y, size, out)
  })
  return out
}

/** Rows of items, linked, in an order with few crossings. */
function arrange(waves: string[][], needs: ReadonlyMap<string, string[]>): Item[][] {
  const waveOf = new Map(waves.flatMap((ids, r) => ids.map(id => [id, r] as const)))
  const item = (task: string, box: boolean, ends: string[]): Item => ({ task, box, ends, up: [], down: [], w: 0, x: 0 })
  const rows = waves.map(ids => ids.map(id => item(id, true, [id])))
  const boxes = new Map(rows.flat().map(i => [i.task, i]))
  const link = (a: Item, b: Item) => (a.down.push(b), b.up.push(a))
  for (const [from, r] of waveOf) {
    let ends = [...needs].filter(([, list]) => list.includes(from)).map(([id]) => id)
    let at = boxes.get(from)!
    for (let next = r + 1; ends.length > 0; next++) {
      for (const id of ends) if (waveOf.get(id) === next) link(at, boxes.get(id)!)
      ends = ends.filter(id => waveOf.get(id)! > next)
      if (ends.length === 0) break
      const lane = item(from, false, ends)
      rows[next]!.push(lane)
      link(at, lane)
      at = lane
    }
  }
  // Put each item near the middle of what it is connected to, down and up in turn; keep the best try.
  let best = rows.map(r => [...r])
  let fewest = crossings(best)
  let tryRows = best
  for (let n = 0; n < 8 && fewest > 0; n++) {
    const down = n % 2 === 0
    tryRows = tryRows.map(r => [...r])
    const at = new Map(tryRows.flatMap(r => r.map((x, i) => [x, i] as const)))
    for (const row of down ? tryRows : [...tryRows].reverse()) {
      const key = new Map(row.map((x, i) => [x, mean((down ? x.up : x.down).map(o => at.get(o)!)) ?? i]))
      row.sort((a, b) => key.get(a)! - key.get(b)!)
      row.forEach((x, i) => at.set(x, i))
    }
    const found = crossings(tryRows)
    if (found < fewest) [best, fewest] = [tryRows, found]
  }
  return best
}

const mean = (n: number[]): number | null => (n.length === 0 ? null : n.reduce((a, b) => a + b, 0) / n.length)

function crossings(rows: Item[][]): number {
  let n = 0
  for (const row of rows) {
    const links = row.flatMap((a, i) => a.down.map(b => [i, rows.find(r => r.includes(b))!.indexOf(b)] as const))
    links.forEach(([a, b], i) => links.slice(i + 1).forEach(([c, d]) => (n += (a - c) * (b - d) < 0 ? 1 : 0)))
  }
  return n
}

const centre = (i: Item): number => Math.floor(i.x + i.w / 2)

/** Sets every item's x, near what it is connected to and without overlaps; returns the width used. */
function place(rows: Item[][], size: Size): number {
  let node = size.maxNode
  for (const row of rows) {
    const boxes = row.filter(i => i.box).length
    const rest = (row.length - boxes) * size.lane + (row.length - 1) * size.gap
    if (boxes > 0) node = Math.min(node, Math.floor((size.width - rest) / boxes))
  }
  node = Math.max(size.minNode, node)
  const span = (row: Item[]) => row.reduce((n, i) => n + i.w + size.gap, -size.gap)
  for (const i of rows.flat()) i.w = i.box ? node : size.lane
  const width = Math.max(size.width, ...rows.map(span))

  const put = (row: Item[], want: (i: Item) => number | null) => {
    // Nearest positions in this order: what would overlap moves as one block, to the block's mean.
    const free = Math.max(0, width - span(row))
    const blocks: { sum: number; n: number }[] = []
    let offset = 0
    for (const i of row) {
      blocks.push({ sum: (want(i) ?? i.x + i.w / 2) - i.w / 2 - offset, n: 1 })
      while (blocks.length > 1 && blocks.at(-2)!.sum / blocks.at(-2)!.n >= blocks.at(-1)!.sum / blocks.at(-1)!.n) {
        const b = blocks.pop()!
        blocks.at(-1)!.sum += b.sum
        blocks.at(-1)!.n += b.n
      }
      offset += i.w + size.gap
    }
    const shift = blocks.flatMap(b => Array<number>(b.n).fill(Math.min(free, Math.max(0, b.sum / b.n))))
    offset = 0
    row.forEach((i, k) => {
      i.x = shift[k]! + offset
      offset += i.w + size.gap
    })
  }
  for (const row of rows) put(row, () => width / 2)
  const mid = (i: Item) => i.x + i.w / 2
  for (let n = 0; n < 60; n++) for (const row of n % 2 === 0 ? rows : [...rows].reverse()) put(row, i => mean([...i.up, ...i.down].map(mid)))
  for (const i of rows.flat()) i.x = Math.round(i.x)
  return width
}

type Group = { from: Item[]; to: { item: Item; x: number }[]; level: number }

/** Draws the lines from `row` (its boxes end at `top`) to the next one; returns where that starts. */
function connect(row: Item[], top: number, size: Size, out: Dag): number {
  const groups: Group[] = []
  for (const i of row) {
    if (i.down.length === 0) continue
    const same = groups.find(g => g.to.length === i.down.length && g.to.every(t => i.down.includes(t.item)))
    if (same) same.from.push(i)
    else groups.push({ from: [i], to: i.down.map(item => ({ item, x: centre(item) })), level: 0 })
  }
  const from = (g: Group) => g.from.map(centre)
  // Several groups into one task: side by side, the one straight above it in the middle.
  for (const item of new Set(groups.flatMap(g => g.to.map(t => t.item)))) {
    const into = groups.filter(g => g.to.some(t => t.item === item)).sort((a, b) => mean(from(a))! - mean(from(b))!)
    const straight = into.findIndex(g => g.from.length === 1 && centre(g.from[0]!) === centre(item))
    const middle = straight >= 0 ? straight : (into.length - 1) / 2
    const step = Math.min(size.port, Math.floor((item.w - 2) / (into.length + 1)))
    into.forEach((g, i) => (g.to.find(t => t.item === item)!.x += Math.round((i - middle) * step)))
  }
  const xs = (g: Group) => [...from(g), ...g.to.map(t => t.x)]
  const isStraight = (g: Group) => new Set(xs(g)).size === 1
  const overlap = (a: Group, b: Group) => Math.min(...xs(a)) <= Math.max(...xs(b)) && Math.min(...xs(b)) <= Math.max(...xs(a))
  /** `a` comes down where `b` goes on: a's track must be above b's, or the two would run into one line. */
  const above = (a: Group, b: Group) => a !== b && from(a).some(x => b.to.some(t => t.x === x))

  const bent = groups.filter(g => !isStraight(g)).sort((a, b) => Math.min(...xs(a)) - Math.min(...xs(b)))
  const placed: Group[] = []
  while (placed.length < bent.length) {
    const left = bent.filter(g => !placed.includes(g))
    const g = left.find(x => !left.some(o => above(o, x))) ?? left[0]!
    // A circle: let the lines into g's tasks step aside of those that still come down there.
    for (const o of left) if (above(o, g)) for (const t of g.to) if (from(o).includes(t.x)) t.x += Math.max(1, Math.round(size.port / 2))
    g.level = placed.filter(p => above(p, g)).reduce((n, p) => Math.max(n, p.level + 1), 0)
    while (placed.some(p => p.level === g.level && overlap(p, g))) g.level++
    placed.push(g)
  }

  const end = top + size.before + Math.max(0, ...bent.map(g => g.level)) * size.track + size.after
  const lines: (Line & { group: Group })[] = []
  for (const g of groups) {
    const y = isStraight(g) ? end : top + size.before + g.level * size.track
    const edges = (sources: Item[], targets: Group['to']): Edge[] => sources.flatMap(s => targets.flatMap(t => t.item.ends.filter(e => s.ends.includes(e) || s.box).map((e): Edge => [s.task, e])))
    const add = (x1: number, y1: number, x2: number, y2: number, e: Edge[]) => lines.push({ x1, y1, x2, y2, edges: e, group: g })
    for (const s of g.from) add(centre(s), top, centre(s), y, edges([s], g.to))
    if (!isStraight(g)) {
      for (const t of g.to) add(t.x, y, t.x, end, edges(g.from, [t]))
      const stops = [...new Set(xs(g))].sort((a, b) => a - b)
      stops.slice(1).forEach((x, i) => {
        const x0 = stops[i]!
        const over = (a: number, b: number) => Math.min(a, b) <= x0 && Math.max(a, b) >= x
        add(x0, y, x, y, g.from.flatMap(s => edges([s], g.to.filter(t => over(centre(s), t.x)))))
      })
    }
    for (const t of g.to) if (t.item.box) out.arrows.push({ x: t.x, y: end, to: t.item.task })
  }
  for (const h of lines) {
    if (h.y1 !== h.y2) continue
    for (const v of lines) if (v.x1 === v.x2 && v.group !== h.group && v.x1 > h.x1 && v.x1 < h.x2 && v.y1 < h.y1 && v.y2 > h.y1) out.crossings.push({ x: v.x1, y: h.y1 })
  }
  out.lines.push(...lines.map(({ group: _, ...l }) => l))
  return end
}

/** The task nearest to `id` in a direction, or `id` when there is none. */
export function nextNode(dag: Dag, id: string | null, to: 'up' | 'down' | 'left' | 'right'): string | null {
  const at = dag.nodes.find(n => n.id === id)
  if (!at) return dag.nodes[0]?.id ?? null
  const side = to === 'left' || to === 'right'
  const sign = to === 'left' || to === 'up' ? -1 : 1
  const dx = (n: DagNode) => n.x + n.w / 2 - at.x - at.w / 2
  const there = dag.nodes.filter(n => (side ? n.y === at.y && dx(n) * sign > 0 : (n.y - at.y) * sign > 0))
  // Up and down: the nearest row first, then the nearest box in it.
  there.sort((a, b) => Math.abs(a.y - at.y) - Math.abs(b.y - at.y) || Math.abs(dx(a)) - Math.abs(dx(b)))
  return there[0]?.id ?? at.id
}
