// One terminal screen of the graph as text with ANSI colours: header, graph, the selected task, keys. Pure.

import type { OmhTaskStatus } from '../../core/types'
import { clean, detail, graphRows, laneText, type LoadedRun, type Row, rowNote, summary } from '../core'

declare const Bun: { stringWidth(s: string): number }

const SGR = { bold: '1', dim: '2', red: '31', green: '32', yellow: '33', blue: '34', cyan: '36', inverse: '7' }
type Style = keyof typeof SGR
const paint = (s: string, ...styles: Style[]) => (styles.length === 0 || s === '' ? s : `\x1b[${styles.map(x => SGR[x]).join(';')}m${s}\x1b[0m`)

const COLOR: Record<OmhTaskStatus, Style> = { pending: 'dim', working: 'blue', blocked: 'yellow', alert: 'red', reported: 'cyan', verified: 'green', abandoned: 'dim' }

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
  const { view, tasks } = f.run
  const head = [paint(cut(clean(view.goal), f.width), 'bold'), paint(cut(`${view.id} · ${summary(f.run)}${f.place ? ` · run ${f.place}` : ''}`, f.width), 'dim'), '']
  const rows = graphRows(view, new Map([...tasks].map(([id, t]) => [id, t.deps])))
  const body = rows.map(r => drawRow(r, f))
  const lines = f.selected === null ? [] : detail(f.run, f.selected, f.now)
  const info = lines.length === 0 ? [] : [paint('─'.repeat(f.width), 'dim'), ...lines.map((l, i) => paint(cut(l, f.width), ...(i === 0 ? (['bold'] as const) : [])))]
  const foot = f.place === null ? [] : [f.message ? paint(cut(clean(f.message), f.width), 'yellow') : paint(cut('↑↓ task · ←→ run · enter go to worker · q quit', f.width), 'dim')]

  // The graph comes first when the pane is short: the detail gives way.
  const room = f.height - head.length - foot.length
  const shown = room - info.length >= Math.min(body.length, 5) ? info : []
  const space = Math.max(1, room - shown.length)
  const at = Math.max(0, rows.findIndex(r => r.kind === 'task' && r.task.id === f.selected))
  const top = Math.max(0, Math.min(at - Math.floor(space / 2), body.length - space))
  return [...head, ...body.slice(top, top + space), ...shown, ...foot].slice(0, f.height)
}

function drawRow(r: Row, f: FrameInput): string {
  // Many parallel tasks in a narrow pane: the lanes are cut too, so a row never wraps.
  const lanes = laneText(r).slice(0, Math.max(0, f.width - 1))
  const room = f.width - lanes.length - 1
  if (r.kind === 'join') return paint(lanes, 'dim')
  if (r.kind === 'wave') {
    const current = r.wave.id === f.run.view.current
    const text = cut(`${r.wave.gatePassed ? '✓' : current ? '▶' : ' '} Wave ${r.wave.id}${current ? ` — gate: ${clean(r.wave.gate)}` : ''}`, room)
    return `${paint(lanes, 'dim')} ${paint(text, current ? 'bold' : 'dim')}`
  }
  const t = r.task
  const note = rowNote(f.run, t, f.now)
  const text = cut(`  ${t.id} ${clean(t.title)}${note ? ` · ${note}` : ''}`, room)
  const styles: Style[] = t.id === f.selected ? ['inverse'] : t.status === 'verified' ? [] : [COLOR[t.status]]
  const at = r.cells.findIndex(c => c.node) * 2
  return `${paint(lanes.slice(0, at), 'dim')}${paint(lanes.slice(at, at + 1), COLOR[t.status], 'bold')}${paint(lanes.slice(at + 1), 'dim')} ${paint(text, ...styles)}`
}
