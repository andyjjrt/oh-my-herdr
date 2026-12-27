// Words both views show. Pure.

import type { OmhTaskView } from '../../core/types'
import type { LoadedRun } from './read'

/** Plan and worker text on one line, without control characters (it must not move a cursor or restyle). */
export const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim()

export function duration(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60_000))
  if (min < 60) return `${min}m`
  if (min < 1440) return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, '0')}m`
  return `${Math.floor(min / 1440)}d${Math.floor((min % 1440) / 60)}h`
}

export const tasksOf = (run: LoadedRun): OmhTaskView[] => run.view.waves.flatMap(w => w.tasks)

/** 2/6 closed */
export function summary(run: LoadedRun): string {
  const all = tasksOf(run)
  const closed = all.filter(t => t.status === 'verified' || t.status === 'abandoned').length
  return `${closed}/${all.length} closed`
}

/** What a task's row says beside its title: how long it has run, or why it needs someone. */
export function rowNote(run: LoadedRun, t: OmhTaskView, now: number): string {
  if (t.status === 'blocked' || t.status === 'alert') return clean(t.note ?? '')
  const sent = run.tasks.get(t.id)?.dispatchedAt ?? null
  return t.status === 'working' && sent !== null ? duration(now - sent) : ''
}

/** The selected task, one line each: its title, how it is going, and what it waits for or needs, if anything. */
export function detail(run: LoadedRun, id: string, now: number): string[] {
  const info = run.tasks.get(id)
  const all = tasksOf(run)
  const t = all.find(x => x.id === id)
  if (!info || !t) return []
  const waits = info.deps.filter(d => !all.some(x => x.id === d && (x.status === 'verified' || x.status === 'abandoned')))
  const time = info.dispatchedAt === null ? null : info.closedAt !== null ? `took ${duration(info.closedAt - info.dispatchedAt)}` : `sent ${duration(now - info.dispatchedAt)} ago`
  return [
    `${t.id} ${t.title}`,
    [t.status, t.profile, info.retries > 0 ? `${info.retries} retries` : null, time].filter(Boolean).join(' · '),
    t.status === 'pending' && waits.length > 0 ? `waiting for ${waits.join(', ')}` : t.status === 'blocked' || t.status === 'alert' ? t.note : null,
  ]
    .filter((l): l is string => Boolean(l))
    .map(clean)
}
