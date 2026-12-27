// What a view of the graph is showing: which run, which task, and reading them again. Both views
// (graph/tui, graph/app) keep one of these and only draw it.

import type { OmhTaskStatus } from '../../core/types'
import { type LoadedRun, parseRun, readParts, runIds, type Shell } from './read'
import { tasksOf } from './text'

export class Viewer {
  runs: string[] = []
  id: string | null = null
  run: LoadedRun | null = null
  error: string | null = null
  selected: string | null = null
  /** False until the first read has answered. */
  ready = false
  /** The user moved to a run: stay there. Otherwise follow the first one. */
  private picked = false
  private turn = 0
  private busy = false
  private last = ''

  /** Read again; true when what is shown may have changed. A read already under way is left to finish. */
  async refresh(shell: Shell, cwds: readonly string[]): Promise<boolean> {
    return this.busy ? false : this.read(shell, cwds)
  }

  /** The next (1) or previous (-1) run. */
  async step(shell: Shell, cwds: readonly string[], by: number): Promise<boolean> {
    if (this.runs.length < 2) return false
    this.id = this.runs[(this.runs.indexOf(this.id!) + by + this.runs.length) % this.runs.length]!
    this.picked = true
    return this.read(shell, cwds)
  }

  select(id: string): void {
    this.selected = id
  }

  /** Select the task `by` rows down. */
  move(by: number): void {
    const tasks = this.run === null ? [] : tasksOf(this.run)
    const at = tasks.findIndex(t => t.id === this.selected)
    this.selected = tasks[Math.max(0, Math.min(tasks.length - 1, at + by))]?.id ?? null
  }

  /** Another project: forget the run the user picked in the last one. */
  reset(): void {
    this.turn++
    this.busy = false
    Object.assign(this, { runs: [], id: null, run: null, error: null, selected: null, ready: false, picked: false, last: '' })
  }

  /** Reads the first of `cwds` whose project has a run with a plan. */
  private async read(shell: Shell, cwds: readonly string[]): Promise<boolean> {
    const turn = ++this.turn
    this.busy = true
    try {
      for (const cwd of cwds) {
        // One call reads the list and the run shown last; only when another run is due does it take a second.
        let parts = await readParts(shell, cwd, this.id)
        if (turn !== this.turn) return false
        const runs = runIds(parts)
        if (runs.length === 0) continue
        const id = this.picked && this.id !== null && runs.includes(this.id) ? this.id : runs[0]!
        if (id !== this.id || !parts.has(`runs/${id}/plan.json`)) {
          parts = await readParts(shell, cwd, id)
          if (turn !== this.turn) return false
        }
        return this.show(runs, id, parts)
      }
      return this.show([], null, new Map())
    } catch (err) {
      if (turn !== this.turn) return false
      // Keep the last picture: a remote machine may be back at the next read.
      const error = err instanceof Error ? err.message : String(err)
      const changed = !this.ready || error !== this.error
      this.error = error
      this.ready = true
      this.last = ''
      return changed
    } finally {
      if (turn === this.turn) this.busy = false
    }
  }

  private show(runs: string[], id: string | null, parts: ReadonlyMap<string, string>): boolean {
    const now = JSON.stringify([runs, id, ...parts])
    if (this.ready && now === this.last) return false
    const loaded = id === null ? null : parseRun(parts, id)
    const other = this.run?.view.id !== id // step() has moved `id` already; `run` is what was shown
    this.last = now
    this.ready = true
    this.runs = runs
    this.id = id
    this.error = loaded !== null && 'error' in loaded ? loaded.error : null
    this.run = loaded === null || 'error' in loaded ? null : loaded
    const tasks = this.run === null ? [] : tasksOf(this.run)
    if (other || !tasks.some(t => t.id === this.selected)) {
      // Start on the task that matters now: one needing the user, else one at work, else the next one.
      const first = (...s: OmhTaskStatus[]) => tasks.find(t => s.includes(t.status))
      this.selected = (first('blocked', 'alert') ?? first('working') ?? first('reported') ?? first('pending') ?? tasks[0])?.id ?? null
    }
    return true
  }
}
