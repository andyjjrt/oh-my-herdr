// GENERATED FILE - do not edit; source: /core/progress.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// The progress line, as plain data. Both hosts draw it — opencode in its prompt footer, Claude Code
// in its status line or panel — and each maps the tones to its own colours. Pure.

import { runProgress } from './plan'
import type { OmhOverview, OmhQuota, OmhRunView, OmhTaskStatus, OmhUnreadReview } from './types'

export type Tone = 'base' | 'muted' | 'accent' | 'warning' | 'error' | 'success' | 'info'
export type Segment = { text: string; tone: Tone; bold?: boolean }

export function progressBar(done: number, total: number, width = 6): string {
  const filled = total > 0 ? Math.max(0, Math.min(width, Math.round((done / total) * width))) : 0
  return '█'.repeat(filled) + '░'.repeat(width - filled)
}

/** A run id without its date prefix: 20261127-opencode-port -> opencode-port. */
export function shortRun(id: string): string {
  return id.replace(/^\d{8}-/, '')
}

/** Highest top-level window per provider; only the ones near or at their limit make the hint. */
export function quotaHint(quota: Record<string, OmhQuota>, threshold = 80): string | null {
  const hot: string[] = []
  for (const q of Object.values(quota ?? {})) {
    if (!q || q.error || !Array.isArray(q.windows)) continue
    const used = Math.round(Math.max(0, ...q.windows.map(w => w.usedPercent)))
    if (q.limitReached) hot.push(`${q.provider} limit`)
    else if (used >= threshold) hot.push(`${q.provider} ${used}%`)
  }
  return hot.length > 0 ? `quota ${hot.join(' ')}` : null
}

/**
 * omh <run> ██░░░░ 2/5 · W2/3 · ●2 ◆1 ⚠  1 · quota claude 92%
 * null when there is nothing to show (no run, no plan.json yet, or every gate passed).
 */
export function progressSegments(run: OmhRunView | null, quota: Record<string, OmhQuota> = {}): Segment[] | null {
  if (run === null) return null
  const prog = runProgress(run)
  if (prog === null) return null
  const tasks = run.waves.flatMap(w => w.tasks)
  const count = (...s: OmhTaskStatus[]) => tasks.filter(t => s.includes(t.status)).length
  const working = count('working')
  const reported = count('reported')
  const cells = progressBar(prog.done, prog.total)
  const out: Segment[] = [
    { text: 'omh ', tone: 'accent', bold: true },
    { text: `${shortRun(run.id)} `, tone: 'muted' },
    { text: cells.replace(/░/g, ''), tone: prog.alerts > 0 ? 'warning' : 'accent' },
    { text: cells.replace(/█/g, ''), tone: 'muted' },
    { text: ` ${prog.done}/${prog.total}`, tone: 'base' },
    { text: ` · W${run.current}/${run.waves.length}`, tone: 'muted' },
  ]
  const states: Segment[] = []
  if (working > 0) states.push({ text: ` ●${working}`, tone: 'info' })
  if (reported > 0) states.push({ text: ` ◆${reported}`, tone: 'base' })
  if (prog.alerts > 0) states.push({ text: ` ⚠  ${prog.alerts}`, tone: 'warning' })
  if (states.length > 0) out.push({ text: ' ·', tone: 'muted' }, ...states)
  const hint = quotaHint(quota)
  if (hint !== null) out.push({ text: ` · ${hint}`, tone: 'warning' })
  return out
}

export function progressLine(run: OmhRunView | null, quota: Record<string, OmhQuota> = {}): string | null {
  const segs = progressSegments(run, quota)
  return segs === null ? null : segs.map(s => s.text).join('')
}

/**
 * Worktree-run overview for an unbound session: `omh 2 running · 1 done · ⚠  1 · ✎ draft`.
 * Zero parts are left out; returns null when all counts are 0 and draft is false.
 */
export function overviewSegments(overview: OmhOverview | null): Segment[] | null {
  if (overview === null) return null
  const parts: Segment[] = []
  if (overview.running > 0) parts.push({ text: `${overview.running} running`, tone: 'info' })
  if (overview.done > 0) parts.push({ text: `${overview.done} done`, tone: 'success' })
  if (overview.alerts > 0) parts.push({ text: `⚠  ${overview.alerts}`, tone: 'warning' })
  if (overview.draft) parts.push({ text: '✎ draft', tone: 'muted' })
  if (parts.length === 0) return null
  const out: Segment[] = [{ text: 'omh ', tone: 'accent', bold: true }]
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) out.push({ text: ' · ', tone: 'muted' })
    out.push(parts[i]!)
  }
  return out
}

export function overviewLine(overview: OmhOverview | null): string | null {
  const segs = overviewSegments(overview)
  return segs === null ? null : segs.map(s => s.text).join('')
}

/**
 * Unread finished-review mark: `✉ #42` for one, `✉ #42 #43` for two or three (repeated numbers
 * shown once), `✉ 4` for four or more; null when there is none.
 */
export function reviewSegments(list: OmhUnreadReview[] | null | undefined): Segment[] | null {
  if (!Array.isArray(list) || list.length === 0) return null
  const numbers: number[] = []
  for (const review of list) {
    if (review && typeof review.number === 'number' && !numbers.includes(review.number)) numbers.push(review.number)
  }
  if (numbers.length === 0) return null
  const text = numbers.length <= 3 ? `✉ ${numbers.map(n => `#${n}`).join(' ')}` : `✉ ${numbers.length}`
  return [{ text, tone: 'accent' }]
}

export function reviewLine(list: OmhUnreadReview[] | null | undefined): string | null {
  const segs = reviewSegments(list)
  return segs === null ? null : segs.map(s => s.text).join('')
}
