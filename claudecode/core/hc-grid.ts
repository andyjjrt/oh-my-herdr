// GENERATED FILE - do not edit; source: /core/hc-grid.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// Worker tabs in the Herdr app as a grid. The app puts a new terminal of a tab to the right of the last
// pane, always, and labels cannot say otherwise. So once it has done that, omh rewrites that one tab in
// the app's layout document on this machine's hc (`doc.get` / `doc.set`, document `herdr-app`).
//
// The document holds every space of the user and its format is the app's own. So: only omh worker tabs are
// touched, only while they look exactly as the app or omh left them, and a write carries the version it
// was read at, so hc refuses it when anything changed in between.

import type { Engine } from './host'

const DOC = 'herdr-app'
type Json = Record<string, unknown>
const isRec = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)

/** One call on this machine's hc, for the methods its CLI has no command for; null when it fails. */
async function rpc($: Engine, method: string, params: Json): Promise<{ result: Json } | { error: string | null }> {
  try {
    const res = await $.process.run(['hc', 'connect'], { stdin: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`, timeoutMs: 10_000 })
    for (const line of res.stdout.split('\n')) {
      if (!line.trim()) continue
      const msg: unknown = JSON.parse(line)
      if (!isRec(msg) || msg.id !== 1) continue
      if (isRec(msg.result)) return { result: msg.result }
      const data = isRec(msg.error) ? msg.error.data : null
      return { error: isRec(data) && typeof data.kind === 'string' ? data.kind : null }
    }
  } catch {
    // no hc connect, a cut-off answer: the same as no document
  }
  return { error: null }
}

async function readLayout($: Engine): Promise<{ value: Json; version: number } | null> {
  const r = await rpc($, 'doc.get', { name: DOC })
  if (!('result' in r) || !isRec(r.result.value) || typeof r.result.version !== 'number') return null
  return { value: r.result.value, version: r.result.version }
}

function findTab(doc: Json, id: string): Json | null {
  for (const space of Array.isArray(doc.spaces) ? doc.spaces : []) {
    for (const tab of isRec(space) && Array.isArray(space.tabs) ? space.tabs : []) if (isRec(tab) && tab.id === id) return tab
  }
  return null
}

/** Only these keys, and a share the app gives by halving and adding: a dragged divider leaves other numbers. */
function untouched(node: Json, keys: readonly string[]): boolean {
  if (Object.keys(node).some(k => !keys.includes(k) && k !== 'id' && k !== 'type' && k !== 'size')) return false
  if (node.size === undefined) return true
  if (!isRec(node.size) || Object.keys(node.size).length !== 1 || typeof node.size.weight !== 'number') return false
  return node.size.weight > 0 && Number.isInteger(node.size.weight * 1024)
}

const terminalOf = (pane: Json): string => String((pane.content as Json).terminal)

/** A pane the app made for a labelled terminal (not one the user opened or moved in). */
function isAdopted(node: unknown): node is Json {
  if (!isRec(node) || node.type !== 'block' || !untouched(node, ['content']) || !isRec(node.content)) return false
  const { terminal, ...rest } = node.content
  return typeof terminal === 'string' && Object.keys(rest).length === 0 && String(node.id).startsWith(`adopt:p:${terminal}`)
}

/**
 * The panes of a worker tab by column, and those the app has just put inside a column, which have no place
 * yet. Null when the tab is anything but what the app and omh make: then it is the user's. Pure.
 */
export function readColumns(tab: unknown): { columns: Json[][]; loose: Json[] } | null {
  const root = isRec(tab) ? tab.root : null
  if (!isRec(root) || root.type !== 'row' || !untouched(root, ['children']) || !Array.isArray(root.children)) return null
  const columns: Json[][] = []
  const loose: Json[] = []
  for (const child of root.children) {
    if (isAdopted(child)) {
      columns.push([child])
      continue
    }
    if (!isRec(child) || child.type !== 'column' || !String(child.id).startsWith('omh:') || !untouched(child, ['children']) || !Array.isArray(child.children)) return null
    const column: Json[] = []
    for (const cell of child.children) {
      if (isAdopted(cell)) {
        column.push(cell)
        continue
      }
      // The app split the last cell to the right for a new terminal.
      if (!isRec(cell) || cell.type !== 'row' || !String(cell.id).startsWith('adopt:s:') || !untouched(cell, ['children']) || !Array.isArray(cell.children)) return null
      if (cell.children.length === 0 || !cell.children.every(isAdopted)) return null
      const [first, ...added] = cell.children as Json[]
      column.push(first!)
      loose.push(...added)
    }
    if (column.length > 0) columns.push(column)
  }
  return { columns, loose }
}

/** The tab's tree as an even grid (3 → 1 + 2, 4 → 2×2, 6 → 3×2), moving as few panes as it can; null when it is the user's. Pure. */
export function gridRoot(tab: unknown): Json | null {
  const read = readColumns(tab)
  if (read === null) return null
  const { columns, loose } = read
  const count = columns.flat().length + loose.length
  const width = Math.ceil(Math.sqrt(count))
  while (columns.length > width) loose.unshift(...columns.pop()!)
  for (const pane of loose) {
    if (columns.length < width) {
      columns.push([pane])
      continue
    }
    // The shortest column; the right-most of equals, next to where the app put it.
    let to = columns[0]!
    for (const c of columns) if (c.length <= to.length) to = c
    to.push(pane)
  }
  const even = ({ size: _, ...node }: Json): Json => node
  const root = (tab as Json).root as Json
  return even({
    ...root,
    children: columns.map(c => (c.length === 1 ? even(c[0]!) : { type: 'column', id: `omh:c:${terminalOf(c[0]!)}`, children: c.map(even) })),
  })
}

const STEP_MS = 300

/** Whether the app shows `count` panes in this tab, in a layout omh may rearrange. Waits a little for panes just started. */
export async function gridReady($: Engine, tab: string, count: number, waitMs = 3000): Promise<boolean> {
  for (let left = waitMs; ; left -= STEP_MS) {
    const doc = await readLayout($)
    if (doc === null) return false
    const found = findTab(doc.value, tab)
    if (found !== null) {
      const read = readColumns(found)
      if (read === null) return false
      if (read.columns.flat().length + read.loose.length >= count) return true
    }
    if (left <= 0) return false
    await $.process.run(['sleep', String(STEP_MS / 1000)])
  }
}

/** Once the app has given `address` its pane in `tab`, make the tab a grid. False when it was left as it is. */
export async function arrangeGrid($: Engine, tab: string, address: string, waitMs = 5000): Promise<boolean> {
  for (let left = waitMs; left >= 0; left -= STEP_MS) {
    const doc = await readLayout($)
    if (doc === null) return false
    const found = findTab(doc.value, tab)
    const read = readColumns(found)
    if (found !== null && read === null) return false
    if (found !== null && [...read!.columns.flat(), ...read!.loose].some(p => terminalOf(p) === address)) {
      found.root = gridRoot(found)
      const r = await rpc($, 'doc.set', { name: DOC, version: doc.version, value: doc.value })
      if ('result' in r) return true
      if (r.error !== 'conflict') return false // changed meanwhile: read it again
    }
    await $.process.run(['sleep', String(STEP_MS / 1000)])
  }
  return false
}
