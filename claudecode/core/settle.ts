// GENERATED FILE - do not edit; source: /core/settle.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// The worker state machine. Pure: no `$`, so it is tested directly.
//
//   dispatched ──working──► running ──idle|done──► result.md?
//       │                      │                     ├─ yes → finished
//       │                      │                     └─ no  → checking ──grace──► idle-no-result
//       │                      ├──blocked──► blocked
//       │                      └──gone────► gone
//       │                      │   (checking lasts while the screen shows the agent's own background commands, up to backgroundMs)
//       └── no `working` within stallMs ──► stalled
//
// A worker must be seen `working` after a dispatch before `idle`/`done` counts as the end: right
// after a prompt is submitted the agent is still idle, and that idle is not completion.

import type { OmhPhase, OmhWorker } from './types'

export type SettleEvent =
  | { kind: 'dispatch'; at: number; task: string; run: string; overtimeMs?: number }
  | { kind: 'status'; at: number; status: string } // idle | working | blocked | done | unknown | none | gone
  | { kind: 'tick'; at: number }
  | { kind: 'extend'; at: number; ms: number } // the lead says the task may keep running longer

export type SettleFacts = { hasResult: boolean; stallMs: number; graceMs: number; /** The agent waits at its prompt for its own background commands. */ background?: boolean; backgroundMs?: number }

export type SettleEffect =
  | { type: 'timer'; ms: number } // call step again with a tick after ms
  | { type: 'overtime'; ms: number } // call step again with a tick after ms (its own timer, never the stall one)
  | { type: 'overtime-cancel' } // the task is not running any more: cancel the overtime timer
  | { type: 'settled'; phase: 'finished' } // clean completion
  | { type: 'alert'; phase: 'blocked' | 'stalled' | 'idle-no-result' | 'gone' | 'overtime' } // needs the lead
  | { type: 'recovered' } // left blocked/stalled by itself

export type SettleStep = { worker: OmhWorker; effects: SettleEffect[] }

/** Phases with a task in flight. */
export const ACTIVE: ReadonlySet<OmhPhase> = new Set(['dispatched', 'running', 'checking', 'blocked', 'stalled'])

/** Phases where the worker's task has ended, cleanly or not. */
export const TERMINAL: ReadonlySet<OmhPhase> = new Set(['finished', 'idle-no-result', 'gone'])

export function newWorker(fields: Pick<OmhWorker, 'name' | 'pane' | 'profile' | 'family' | 'agent'>): OmhWorker {
  return {
    ...fields,
    phase: 'idle',
    task: null,
    run: null,
    dispatchedAt: null,
    sawWorking: false,
    checkSince: null,
    lastStatus: 'unknown',
    diagnosis: null,
    overtimeMs: 0,
    overtimeAt: null,
  }
}

export function step(worker: OmhWorker, event: SettleEvent, facts: SettleFacts): SettleStep {
  // Defaults cover a worker persisted by an older version, before the time gate existed.
  const w: OmhWorker = { ...worker, overtimeMs: worker.overtimeMs ?? 0, overtimeAt: worker.overtimeAt ?? null }
  const effects: SettleEffect[] = []
  const to = (phase: OmhPhase) => {
    w.phase = phase
    if (phase !== 'blocked' && w.blockedHold != null) w.blockedHold = null
  }
  // `keepDue` leaves the due time in place (blocked), so coming back to running can re-arm from it.
  const cancelOvertime = (keepDue = false) => {
    if (w.overtimeAt !== null) effects.push({ type: 'overtime-cancel' })
    if (!keepDue) w.overtimeAt = null
  }
  // Back to work after a pause: one fresh timer from the kept due (at once if it already passed).
  const rearmOvertime = (at: number) => {
    if (w.overtimeAt !== null) effects.push({ type: 'overtime', ms: Math.max(0, w.overtimeAt - at) })
  }
  const finish = () => {
    cancelOvertime()
    to('finished')
    w.checkSince = null
    effects.push({ type: 'settled', phase: 'finished' })
  }

  if (event.kind === 'dispatch') {
    const wasArmed = w.overtimeAt !== null
    w.task = event.task
    w.run = event.run
    w.dispatchedAt = event.at
    w.sawWorking = false
    w.checkSince = null
    w.diagnosis = null
    w.overtimeMs = event.overtimeMs ?? 0
    w.overtimeAt = w.overtimeMs > 0 ? event.at + w.overtimeMs : null
    to('dispatched')
    effects.push({ type: 'timer', ms: facts.stallMs })
    if (w.overtimeMs > 0) effects.push({ type: 'overtime', ms: w.overtimeMs })
    else if (wasArmed) effects.push({ type: 'overtime-cancel' })
    return { worker: w, effects }
  }

  if (event.kind === 'extend') {
    // Only a task still in flight takes an extension; a landed result is the settle path's business.
    if (event.ms > 0 && w.task !== null && ACTIVE.has(w.phase) && !facts.hasResult) {
      w.overtimeAt = event.at + event.ms
      w.diagnosis = null
      effects.push({ type: 'recovered' }) // clears the `overtime` outcome in dispatch.json
      effects.push({ type: 'overtime', ms: event.ms })
    }
    return { worker: w, effects }
  }

  if (event.kind === 'status') {
    w.lastStatus = event.status
    const st = event.status

    if (st === 'gone') {
      if (ACTIVE.has(w.phase)) {
        if (facts.hasResult) finish()
        else {
          cancelOvertime()
          to('gone')
          effects.push({ type: 'alert', phase: 'gone' })
        }
      } else if (w.phase !== 'finished' && w.phase !== 'idle-no-result') {
        to('gone')
      }
      return { worker: w, effects }
    }

    if (w.phase === 'idle-no-result' && w.task !== null) {
      // Called idle too early: it is back at the task, or its report landed after all.
      if (st === 'working') {
        w.sawWorking = true
        to('running')
        effects.push({ type: 'recovered' })
        rearmOvertime(event.at)
      } else if ((st === 'idle' || st === 'done') && facts.hasResult) {
        finish()
        effects.unshift({ type: 'recovered' })
      }
      return { worker: w, effects }
    }

    if (!ACTIVE.has(w.phase)) {
      return { worker: w, effects }
    }

    if (st === 'working') {
      const wasStuck = w.phase === 'blocked' || w.phase === 'stalled'
      const wasPaused = w.phase !== 'running' && w.phase !== 'dispatched'
      w.sawWorking = true
      w.checkSince = null
      to('running')
      if (wasStuck) effects.push({ type: 'recovered' })
      // blocked/checking/stalled paused the timer but kept the due time: resume from where the task stood.
      if (wasPaused) rearmOvertime(event.at)
      return { worker: w, effects }
    }

    if (st === 'blocked') {
      // A dialog after the prompt is proof the prompt arrived.
      w.sawWorking = true
      if (w.phase !== 'blocked') {
        cancelOvertime(true)
        to('blocked')
        effects.push({ type: 'alert', phase: 'blocked' })
      }
      return { worker: w, effects }
    }

    if (st === 'idle' || st === 'done') {
      if (!w.sawWorking) {
        // A stalled worker whose `working` was missed, now idle with its report: it did the task.
        if (w.phase === 'stalled' && facts.hasResult) {
          finish()
          effects.unshift({ type: 'recovered' })
        }
        // Otherwise the idle right after a prompt; the stall timer decides if it never starts.
        return { worker: w, effects }
      }
      if (facts.hasResult) {
        finish()
        return { worker: w, effects }
      }
      if (w.phase !== 'checking') {
        if (w.phase === 'blocked') effects.push({ type: 'recovered' })
        // Keep the due: a worker that goes idle without a report and then resumes is still timed.
        cancelOvertime(true)
        to('checking')
        w.checkSince = event.at
        effects.push({ type: 'timer', ms: facts.graceMs })
      }
      return { worker: w, effects }
    }

    return { worker: w, effects } // unknown / none: no evidence either way
  }

  // tick
  // Overtime is an attention event layered on the phase: the worker keeps running and is not moved.
  // Only `dispatched`/`running` and no result: a landed result is the settle path's business, and a
  // blocked/checking worker has its own alert or grace timer.
  // A tick that is about to call a never-started worker stalled raises that alert alone.
  const stallsNow = w.phase === 'dispatched' && !w.sawWorking && w.dispatchedAt !== null && event.at - w.dispatchedAt >= facts.stallMs
  if (event.kind === 'tick' && (w.phase === 'dispatched' || w.phase === 'running') && !facts.hasResult && w.overtimeAt !== null && !stallsNow) {
    if (event.at >= w.overtimeAt) {
      const due = w.overtimeAt
      // After a late timer (sleep, reload) the next reminder is a full limit away, not right behind.
      const next = w.overtimeMs > 0 ? Math.max(due + w.overtimeMs, event.at + w.overtimeMs) : null
      w.overtimeAt = next
      effects.push({ type: 'alert', phase: 'overtime' })
      // A task with no configured limit can still be extended once: then there is nothing to repeat.
      if (next !== null) effects.push({ type: 'overtime', ms: next - event.at })
      else effects.push({ type: 'overtime-cancel' })
    } else {
      // Self-heals a timer lost to a reload; it never moves the due time.
      effects.push({ type: 'overtime', ms: w.overtimeAt - event.at })
    }
  }
  if (facts.hasResult && w.phase === 'idle-no-result' && w.task !== null) {
    finish()
    effects.unshift({ type: 'recovered' })
    return { worker: w, effects }
  }
  if (facts.hasResult && ACTIVE.has(w.phase) && w.phase !== 'blocked') {
    // result.md can land after the grace period, or while herdr missed the transition.
    if (w.phase !== 'dispatched' || w.sawWorking) {
      const wasStuck = w.phase === 'stalled'
      finish()
      if (wasStuck) effects.unshift({ type: 'recovered' })
      return { worker: w, effects }
    }
  }
  if (w.phase === 'dispatched' && !w.sawWorking && w.dispatchedAt !== null && event.at - w.dispatchedAt >= facts.stallMs) {
    if (facts.hasResult) {
      finish()
    } else {
      to('stalled')
      effects.push({ type: 'alert', phase: 'stalled' })
    }
    return { worker: w, effects }
  }
  if (w.phase === 'checking' && w.checkSince !== null) {
    if (facts.hasResult) finish()
    else if (facts.background === true && event.at - w.checkSince < (facts.backgroundMs ?? 0)) {
      effects.push({ type: 'timer', ms: facts.graceMs }) // not idle: look again, until the limit
    } else if (event.at - w.checkSince >= facts.graceMs) {
      cancelOvertime(true)
      to('idle-no-result')
      effects.push({ type: 'alert', phase: 'idle-no-result' })
    } else {
      effects.push({ type: 'timer', ms: facts.graceMs - (event.at - w.checkSince) })
    }
  }
  return { worker: w, effects }
}

/** A worker whose task ended, cleanly or not, can take a new task. */
export function isFree(w: OmhWorker): boolean {
  return w.phase === 'idle' || w.phase === 'finished' || w.phase === 'idle-no-result'
}
