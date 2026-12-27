// The run's tasks as a vertical graph, like `git log --graph`: one row per task in plan order, its
// node on a lane, and a lane running down from each task to the tasks that depend on it. Pure.
// Rows are cells, not text: the terminal view draws them as box characters (laneText), the Herdr
// app mod as lines and dots.
//
//   ✓ │   T1 parser          a lane goes on until the last task that needs it
//   │ ✓   T2 layout
//   ├─╯                      T3 needs both
//   ●     T3 review flow

import type { OmhRunView, OmhTaskStatus, OmhTaskView, OmhWaveView } from '../../core/types'

export type Deps = ReadonlyMap<string, readonly string[]>

/** One column of a row: the sides its line reaches. */
export type Cell = {
  up: boolean
  down: boolean
  left: boolean
  right: boolean
  /** A lane and a joining line pass over each other here without being connected. */
  crossing: boolean
  /** The task's own node is here. */
  node: boolean
}

export type Row = { cells: Cell[] } & ({ kind: 'wave'; wave: OmhWaveView } | { kind: 'join' } | { kind: 'task'; task: OmhTaskView; wave: OmhWaveView })

export const ICON: Record<OmhTaskStatus, string> = { pending: '○', working: '●', blocked: '?', alert: '!', reported: '◆', verified: '✓', abandoned: '✗' }

/**
 * Drop a dependency another one already implies (T3 needs T1 and T2, T2 needs T1: T1 is left out),
 * so the graph has only the lanes it needs. `order` lists every task after its dependencies.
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

const cell = (over: Partial<Cell> = {}): Cell => ({ up: false, down: false, left: false, right: false, crossing: false, node: false, ...over })

export function graphRows(run: OmhRunView, deps: Deps): Row[] {
  const order = run.waves.flatMap(w => w.tasks.map(t => t.id))
  const needs = directDeps(order, deps)
  const waiting = new Map<string, number>(order.map(id => [id, 0])) // tasks still to draw that need this one
  for (const list of needs.values()) for (const d of list) waiting.set(d, waiting.get(d)! + 1)

  const lanes: (string | null)[] = [] // column → the task whose lane it is
  const passing = () => lanes.map(l => cell({ up: l !== null, down: l !== null }))
  const rows: Row[] = []
  for (const wave of run.waves) {
    if (wave.tasks.length === 0) rows.push({ kind: 'wave', wave, cells: passing() })
    for (const task of wave.tasks) {
      const own = needs.get(task.id)!
      const from = own.map(d => lanes.indexOf(d))
      for (const d of own) waiting.set(d, waiting.get(d)! - 1)
      const ends = (c: number) => waiting.get(lanes[c]!) === 0
      // Take over the leftmost lane that ends here, else the first free column.
      let column = [...from].sort((a, b) => a - b).find(ends) ?? -1
      if (column < 0) column = lanes.indexOf(null)
      if (column < 0) column = lanes.push(null) - 1

      if (from.some(c => c !== column)) {
        const joined = [...from, column]
        const lo = Math.min(...joined)
        const hi = Math.max(...joined)
        const cells = passing().map((lane, c) => {
          const across = { left: c > lo && c <= hi, right: c >= lo && c < hi }
          if (!joined.includes(c)) return { ...lane, ...across, crossing: lane.up && across.left }
          const up = from.includes(c)
          return cell({ ...across, up, down: c === column || (up && !ends(c)) })
        })
        rows.push({ kind: 'join', cells })
      }
      for (const c of from) if (ends(c)) lanes[c] = null
      // The wave's heading goes below the lines that join for its first task, right above its tasks.
      if (task === wave.tasks[0]) {
        const cells = passing()
        cells[column] = cell({ up: from.length > 0, down: from.length > 0 })
        rows.push({ kind: 'wave', wave, cells })
      }
      const goesOn = waiting.get(task.id)! > 0
      const cells = passing()
      cells[column] = cell({ node: true, up: from.length > 0, down: goesOn })
      rows.push({ kind: 'task', task, wave, cells })
      lanes[column] = goesOn ? task.id : null
    }
  }
  const width = Math.max(0, ...rows.map(r => r.cells.length))
  for (const r of rows) while (r.cells.length < width) r.cells.push(cell())
  return rows
}

/** Box characters by the sides they reach: up 1, down 2, left 4, right 8. */
const BOX: Record<number, string> = { 0: ' ', 3: '│', 5: '╯', 6: '╮', 7: '┤', 9: '╰', 10: '╭', 11: '├', 12: '─', 13: '┴', 14: '┬', 15: '┼' }

/** A row's lanes as text, two characters a column (no gap after the last). */
export function laneText(r: Row): string {
  return r.cells
    .map((c, i) => {
      const box = c.node && r.kind === 'task' ? ICON[r.task.status] : c.crossing ? '│' : BOX[(c.up ? 1 : 0) + (c.down ? 2 : 0) + (c.left ? 4 : 0) + (c.right ? 8 : 0)]!
      return i === r.cells.length - 1 ? box : box + (c.right ? '─' : ' ')
    })
    .join('')
}
