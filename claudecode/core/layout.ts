// GENERATED FILE - do not edit; source: /core/layout.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// Where the next pane worker goes. Pure.
//
// Worker panes live in omh-workers tabs in the lead's own workspace (a new tab lands after the
// lead's). A tab takes at most `maxPanes` panes; then the next tab opens (omh-workers-2, …). In a
// tab, panes fill an even grid of `grid(maxPanes)`: the root pane first, then splits right that
// make the columns, then splits down that make the rows, each with a ratio that keeps the cells
// equal (4 panes: a 2x2 grid). A pane closed since is opened again where it was.

export type TabSlot = {
  tab: string
  /** The tab's root pane, while no worker has taken it yet. */
  freeRoot: string | null
  /** The tab's worker panes in the order they opened, null where one has closed since; null when the tab is gone. */
  panes: (string | null)[] | null
}

export type Placement =
  | { kind: 'root'; tab: string; pane: string }
  /** Split `anchor`, which keeps `ratio` of its space; the new pane takes position `index` in the tab's order. */
  | { kind: 'split'; tab: string; anchor: string; direction: 'right' | 'down'; ratio: number; index: number }
  | { kind: 'new-tab'; label: string }

export const TAB_LABEL = 'omh-workers'

/** Columns and rows of a tab of `cap` panes: as square as it gets, wider than tall. */
export function grid(cap: number): { cols: number; rows: number } {
  const cols = Math.ceil(Math.sqrt(cap))
  return { cols, rows: Math.ceil(cap / cols) }
}

/** How position `i` (from 1) of a tab's grid is made: which position to split, which way, and the share it keeps. */
export function gridCell(i: number, cap: number): { from: number; direction: 'right' | 'down'; ratio: number } {
  const { cols, rows } = grid(cap)
  // The columns first: position i-1 spans the cols-(i-1) columns still to make and keeps one.
  if (i < cols) return { from: i - 1, direction: 'right', ratio: 1 / (cols - i + 1) }
  // Then row r of a column, cut from the cell above it, which spans the rows-(r-1) rows still to make.
  const r = Math.floor((i - cols) / cols) + 1
  return { from: i - cols, direction: 'down', ratio: 1 / (rows - r + 1) }
}

export function place(tabs: readonly TabSlot[], maxPanes: number): Placement {
  const cap = Math.max(1, Math.floor(maxPanes))
  for (const t of tabs) {
    if (t.panes === null) continue
    if (t.freeRoot !== null) return { kind: 'root', tab: t.tab, pane: t.freeRoot }
    const live = t.panes.filter((p): p is string => p !== null)
    if (live.length >= cap || live.length === 0) continue
    const hole = t.panes.findIndex(p => p === null)
    const index = hole === -1 ? t.panes.length : hole
    if (index > 0 && index < cap) {
      const c = gridCell(index, cap)
      const anchor = t.panes[c.from]
      if (anchor) return { kind: 'split', tab: t.tab, anchor, direction: c.direction, ratio: c.ratio, index }
    }
    // The grid's anchor is gone: halve the last pane.
    return { kind: 'split', tab: t.tab, anchor: live[live.length - 1]!, direction: live.length % 2 === 1 ? 'right' : 'down', ratio: 0.5, index }
  }
  const live = tabs.filter(t => t.panes !== null).length
  return { kind: 'new-tab', label: live === 0 ? TAB_LABEL : `${TAB_LABEL}-${live + 1}` }
}
