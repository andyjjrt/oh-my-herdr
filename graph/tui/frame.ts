// One terminal screen of the graph as text with ANSI colours: header, graph, the selected task, keys. Pure.

import type { OmhTaskStatus, OmhTaskView } from '../../core/types'
import { clean, type Dag, detail, layoutDag, lineKind, type LoadedRun, openGate, type Size, statusText, summary, tasksOf } from '../core'

declare const Bun: { stringWidth(s: string): number }

const SGR = { bold: '1', dim: '2', red: '31', green: '32', yellow: '33', blue: '34', cyan: '36', inverse: '7' }
type Style = keyof typeof SGR
const paint = (s: string, ...styles: Style[]) => (styles.length === 0 || s === '' ? s : `\x1b[${styles.map(x => SGR[x]).join(';')}m${s}\x1b[0m`)

const COLOR: Record<OmhTaskStatus, Style> = { pending: 'dim', working: 'blue', blocked: 'yellow', alert: 'red', reported: 'cyan', verified: 'green', abandoned: 'dim' }
const ICON: Record<OmhTaskStatus, string> = { pending: '○', working: '●', blocked: '?', alert: '!', reported: '◆', verified: '✓', abandoned: '✗' }

/** Left of the graph: the waves' numbers. */
const GUTTER = 4
export const SIZE: Omit<Size, 'width'> = { minNode: 16, maxNode: 30, nodeHeight: 4, gap: 2, lane: 1, port: 4, before: 0, track: 1, after: 2 }

export const dagOf = (run: LoadedRun, width: number): Dag =>
  layoutDag(run.view, new Map([...run.tasks].map(([id, t]) => [id, t.deps])), { ...SIZE, width: Math.max(SIZE.minNode, width - GUTTER) })

/** Cut plain text to `width` cells. */
export function cut(s: string, width: number): string {
  if (Bun.stringWidth(s) <= width) return s
  if (width <= 0) return ''
  let out = ''
  let used = 0
  for (const ch of s) {
    const w = Bun.stringWidth(ch)
    if (used + w > width - 1) break
    out += ch
    used += w
  }
  return `${out}…`
}

export type FrameInput = {
  run: LoadedRun
  selected: string | null
  width: number
  /** Rows available; the graph scrolls inside them. Infinity prints everything. */
  height: number
  now: number
  /** This run's place among the runs, e.g. "2/13"; null hides it and the keys (a printed snapshot). */
  place: string | null
  message?: string | null
}

export function frame(f: FrameInput): string[] {
  const { view } = f.run
  const gate = openGate(f.run)
  const head = [
    paint(cut(clean(view.goal), f.width), 'bold'),
    paint(cut(`${view.id} · ${summary(f.run)}${f.place ? ` · run ${f.place}` : ''}`, f.width), 'dim'),
    ...(gate === null ? [] : [paint(cut(gate, f.width), 'yellow')]),
    '',
  ]
  const lines = f.selected === null ? [] : detail(f.run, f.selected, f.now)
  const info = lines.length === 0 ? [] : [paint('─'.repeat(f.width), 'dim'), ...lines.map((l, i) => paint(cut(l, f.width), ...(i === 0 ? (['bold'] as const) : [])))]
  const foot = f.place === null ? [] : [f.message ? paint(cut(clean(f.message), f.width), 'yellow') : paint(cut('↑↓←→ task · enter go to worker · n p run · q quit', f.width), 'dim')]

  const dag = dagOf(f.run, f.width)
  const cells = draw(dag, f)
  // The graph comes first when the pane is short: the detail gives way.
  const room = f.height - head.length - foot.length
  const shown = room - info.length >= Math.min(cells.length, SIZE.nodeHeight + 2) ? info : []
  const rows = Math.max(1, Math.min(cells.length, room - shown.length))
  const columns = f.height === Infinity ? dag.width : Math.max(1, f.width - GUTTER)
  // Scrolled so that the selected box is in the middle, as far as there is more to show.
  const at = dag.nodes.find(n => n.id === f.selected)
  const from = (middle: number, view: number, all: number) => Math.max(0, Math.min(Math.floor(middle - view / 2), all - view))
  const top = at ? from(at.y + at.h / 2, rows, cells.length) : 0
  const left = at ? from(at.x + at.w / 2, columns, dag.width) : 0
  const body = cells.slice(top, top + rows).map((row, i) => (f.width <= GUTTER ? '' : gutter(dag, f.run, top + i) + rowText(row.slice(left, left + columns))))
  return [...head, ...body, ...shown, ...foot].slice(0, f.height)
}

function gutter(dag: Dag, run: LoadedRun, y: number): string {
  const wave = run.view.waves.find(w => dag.waves.some(d => d.id === w.id && (d.y === y || d.y + 1 === y)))
  if (!wave) return ' '.repeat(GUTTER)
  const first = dag.waves.some(d => d.id === wave.id && d.y === y)
  const text = first ? `W${wave.id}` : wave.gatePassed ? '✓' : ''
  return paint(cut(text, GUTTER - 1).padEnd(GUTTER), wave.id === run.view.current ? 'bold' : 'dim')
}

/** One character of the screen; the second half of a wide one is ''. */
type Cell = { ch: string; styles: Style[] }

const UP = 1, DOWN = 2, LEFT = 4, RIGHT = 8
const BOX: Record<number, string> = { 1: '│', 2: '│', 3: '│', 4: '─', 5: '╯', 6: '╮', 7: '┤', 8: '─', 9: '╰', 10: '╭', 11: '├', 12: '─', 13: '┴', 14: '┬', 15: '┼' }

function draw(dag: Dag, f: FrameInput): Cell[][] {
  const grid: Cell[][] = Array.from({ length: dag.height }, () => Array.from({ length: dag.width }, () => ({ ch: ' ', styles: [] })))
  const sides = new Map<Cell, number>()
  const set = (x: number, y: number, side: number, styles: Style[]) => {
    const c = grid[y]?.[x]
    if (!c) return
    sides.set(c, (sides.get(c) ?? 0) | side)
    c.ch = BOX[sides.get(c)!]!
    c.styles = styles
  }
  const styleOf = { plain: ['dim'], running: ['blue'], selected: ['bold'] } satisfies Record<string, Style[]>
  const order = ['plain', 'running', 'selected']
  const lines = dag.lines.map(l => ({ ...l, kind: lineKind(f.run, l, f.selected) })).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
  for (const l of lines) {
    const s = styleOf[l.kind]
    for (let x = l.x1; x < l.x2; x++) (set(x, l.y1, RIGHT, s), set(x + 1, l.y1, LEFT, s))
    if (l.x1 === l.x2 && dag.nodes.some(n => n.y + n.h === l.y1 && Math.floor(n.x + n.w / 2) === l.x1 && l.edges.some(([from]) => from === n.id))) set(l.x1, l.y1, UP, s) // out of a box
    for (let y = l.y1; y < l.y2; y++) (set(l.x1, y, DOWN, s), set(l.x1, y + 1, UP, s))
  }
  for (const c of dag.crossings) grid[c.y]![c.x] = { ...grid[c.y]![c.x]!, ch: '│' }
  for (const a of dag.arrows) grid[a.y - 1]![a.x] = { ...grid[a.y - 1]![a.x]!, ch: '▼' }

  const tasks = new Map(tasksOf(f.run).map(t => [t.id, t]))
  for (const n of dag.nodes) {
    const t = tasks.get(n.id)!
    const color = COLOR[t.status]
    const picked = n.id === f.selected
    const edge: Style[] = picked ? ['bold'] : [color]
    const [h, v, tl, tr, bl, br] = picked ? ['━', '┃', '┏', '┓', '┗', '┛'] : ['─', '│', '╭', '╮', '╰', '╯']
    const write = (y: number, text: string, styles: Style[]) => {
      let x = n.x + 2
      for (const ch of cut(text, n.w - 4)) {
        const wide = Bun.stringWidth(ch)
        if (wide === 0) continue
        grid[y]![x] = { ch, styles }
        if (wide === 2) grid[y]![x + 1] = { ch: '', styles }
        x += wide
      }
    }
    for (let y = n.y; y < n.y + n.h; y++) {
      for (let x = n.x; x < n.x + n.w; x++) {
        const row = y === n.y ? [tl, h, tr] : y === n.y + n.h - 1 ? [bl, h, br] : [v, ' ', v]
        grid[y]![x] = { ch: (x === n.x ? row[0] : x === n.x + n.w - 1 ? row[2] : row[1])!, styles: edge }
      }
    }
    write(n.y + 1, `${n.id} ${clean(t.title)}`, t.status === 'pending' || t.status === 'abandoned' ? ['dim'] : picked ? ['bold'] : [])
    write(n.y + 2, `${ICON[t.status]} ${statusText(f.run, t as OmhTaskView, f.now)}`, [color])
    if (dag.lines.some(l => l.edges.some(([from]) => from === n.id) && l.y1 === n.y + n.h)) {
      const c = grid[n.y + n.h - 1]![Math.floor(n.x + n.w / 2)]!
      c.ch = picked ? '┯' : '┬'
    }
  }
  return grid
}

/** The cells as text, one escape sequence per run of equal style; half a wide character is a space. */
function rowText(row: Cell[]): string {
  let out = ''
  let text = ''
  let styles: Style[] = []
  const flush = () => ((out += paint(text, ...styles)), (text = ''))
  row.forEach((c, i) => {
    const half = (c.ch === '' && i === 0) || (Bun.stringWidth(c.ch) === 2 && i === row.length - 1)
    if (c.styles.join() !== styles.join()) (flush(), (styles = c.styles))
    text += half ? ' ' : c.ch
  })
  flush()
  return out
}
