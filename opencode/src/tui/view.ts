// What the TUI part draws, as plain data: the progress line (prompt.footer.status or
// session.composer.top, per `display`) and the board lines (session.panel). The .tsx only maps
// tones to theme colours. The progress line is shared with Claude Code (core/progress.ts); the
// board mirrors claudecode/hooks/lib/board.tsx.

import { overviewSegments, progressSegments, reviewSegments, type Segment, type Tone } from '../../../core/progress'
import { isSubagentWorker } from '../../../core/subagent'
import type { OmhOverview, OmhQuota, OmhRunView, OmhTaskStatus, OmhWorker } from '../../../core/types'
import type { Snapshot } from '../rpc/protocol'

export { progressBar, shortRun, quotaHint, overviewSegments, overviewLine, reviewSegments, reviewLine, type Tone, type Segment } from '../../../core/progress'

export type OverviewSnapshot = Snapshot & { overview?: OmhOverview | null }

/**
 * omh <run> ██░░░░ 2/5 · W2/3 · ●2 ◆1 ⚠  1 · quota claude 92%
 * Or, when unbound with no local plan.json, the worktree-run overview:
 * omh 2 running · 1 done · ⚠  1 · ✎ draft
 * null when there is nothing to show (no server, no run, no overview): the slot stays empty.
 */
export function statusSegments(snap: OverviewSnapshot | null): Segment[] | null {
  if (snap === null || !snap.active) return null
  const base = progressSegments(snap.run, snap.quota) ?? overviewSegments(snap.overview ?? null)
  const mark = reviewSegments(snap.reviews ?? [])
  if (mark === null) return base
  if (base === null) return [{ text: 'omh ', tone: 'accent', bold: true }, ...mark]
  return [...base, { text: ' · ', tone: 'muted' }, ...mark]
}

export function statusLine(snap: OverviewSnapshot | null): string | null {
  const segs = statusSegments(snap)
  return segs === null ? null : segs.map(s => s.text).join('')
}

const ICON: Record<OmhTaskStatus, string> = {
  pending: '·',
  working: '●',
  blocked: '⚠',
  alert: '!',
  reported: '◆',
  verified: '✓',
  abandoned: '✗',
}

const TASK_TONE: Record<OmhTaskStatus, Tone> = {
  pending: 'muted',
  working: 'info',
  blocked: 'warning',
  alert: 'error',
  reported: 'accent',
  verified: 'success',
  abandoned: 'muted',
}

/** `wrap: false`: one row, cut at the panel's edge (task and worker rows); the rest wraps. */
export type Line = { text: string; tone: Tone; bold?: boolean; wrap?: boolean }

function workerTone(w: OmhWorker): Tone {
  if (w.phase === 'blocked' || w.phase === 'stalled') return 'warning'
  if (w.phase === 'gone' || w.phase === 'idle-no-result') return 'error'
  return 'base'
}

/** The board: run, waves and tasks, workers, quota. `null` snapshot = no server part answering. */
export function boardLines(snap: Snapshot | null): Line[] {
  const lines: Line[] = []
  if (snap === null || !snap.active) {
    lines.push({ text: 'oh-my-herdr is not active in this opencode server.', tone: 'muted' })
    return lines
  }
  const run: OmhRunView | null = snap.run
  if (run === null) {
    lines.push({ text: 'No run in progress. /ulw <goal> starts one.', tone: 'muted' })
  } else {
    lines.push({ text: run.goal, tone: 'base', bold: true })
    lines.push({ text: run.id, tone: 'muted' })
    for (const w of run.waves) {
      const isCurrent = w.id === run.current
      lines.push({ text: `${w.gatePassed ? '✓' : isCurrent ? '▶' : ' '} Wave ${w.id} — gate: ${w.gate}`, tone: w.gatePassed ? 'muted' : 'base', bold: isCurrent })
      for (const t of w.tasks) {
        const parts = [`   ${ICON[t.status]} ${t.id} ${t.title}`]
        if (t.worker) parts.push(` → ${t.worker}`)
        if (t.profile) parts.push(` (${t.profile})`)
        if (t.note && (t.status === 'alert' || t.status === 'blocked')) parts.push(` — ${t.note}`)
        lines.push({ text: parts.join(''), tone: TASK_TONE[t.status], wrap: false })
      }
    }
  }
  const ws = Object.values(snap.workers)
  if (ws.length > 0) {
    lines.push({ text: ' ', tone: 'base' })
    lines.push({ text: 'Workers', tone: 'base', bold: true })
    for (const w of ws) {
      lines.push({
        text: `${isSubagentWorker(w) ? '◆ ' : '  '}${w.name} ${w.phase} ${w.profile}${w.task ? ` · ${w.task}` : ''}${w.diagnosis ? ` · ${w.diagnosis.verdict}` : ''}`,
        tone: workerTone(w),
        wrap: false,
      })
    }
  }
  const qs = Object.values(snap.quota)
  if (qs.length > 0) {
    lines.push({ text: ' ', tone: 'base' })
    lines.push({
      text: `quota: ${qs.map(q => (q.error ? `${q.provider} ?` : `${q.provider} ${Math.round(Math.max(0, ...q.windows.map(w => w.usedPercent)))}%`)).join(' · ')}`,
      tone: 'muted',
    })
  }
  return lines
}
