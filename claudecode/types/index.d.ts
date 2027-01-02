// $.state contract for oh-my-herdr. These are a cache for drawing; the files under .omh/ are the
// source of truth and every value here is rebuilt from them after a reload.

/** Where a worker stands, from the mod's state machine (core/settle.ts). */
export type OmhPhase =
  | 'idle' // alive, no task
  | 'dispatched' // prompt sent, `working` not seen yet
  | 'running' // seen working
  | 'checking' // went idle after working; waiting for result.md within the grace period
  | 'finished' // result.md written
  | 'blocked' // waiting on a dialog or question
  | 'stalled' // never started working after the prompt
  | 'idle-no-result' // stopped without result.md
  | 'gone' // pane closed or agent exited

export type OmhVerdict =
  | 'finished-late'
  | 'quota-exhausted'
  | 'permission-prompt'
  | 'config-error'
  | 'crashed'
  | 'interrupted'
  | 'no-status-report' // never reported a status to hc while starting
  | 'background-running' // back at its prompt for long while its own background commands still run
  | 'overtime' // running past the task's time limit, still working
  | 'unknown'

export type OmhDiagnosis = { verdict: OmhVerdict; evidence: string; hint: string; at: number }

export type OmhWorker = {
  name: string
  pane: string
  profile: string
  family: string
  agent: string
  phase: OmhPhase
  task: string | null
  run: string | null
  dispatchedAt: number | null
  sawWorking: boolean
  checkSince: number | null
  lastStatus: string
  diagnosis: OmhDiagnosis | null
  /** The time limit this task was dispatched with (0: off), fixed at dispatch. */
  overtimeMs: number
  /** The next time the lead should be woken about overtime, or null when no reminder is armed. */
  overtimeAt: number | null
  /**
   * Set while a `blocked` status is unconfirmed (being judged, or judged a likely false alarm);
   * the lead has not been woken. `checks` is the number of completed re-checks, `nextAt` when the
   * next one is due, `id` this blocked episode (a late timer or answer of an earlier one is dropped).
   */
  blockedHold?: { id: string; checks: number; nextAt: number } | null
}

export type OmhTaskStatus = 'pending' | 'working' | 'blocked' | 'alert' | 'reported' | 'verified' | 'abandoned'

export type OmhTaskView = {
  id: string
  title: string
  category: string
  status: OmhTaskStatus
  worker: string | null
  profile: string | null
  note: string | null
}

export type OmhWaveView = { id: number; gate: string; gatePassed: boolean; tasks: OmhTaskView[] }

export type OmhRunView = { id: string; dir: string; goal: string; current: number | null; waves: OmhWaveView[] }

export type OmhWake = { sections: string[]; settleKey: string }

/** The run a session is bound to, and the checkout it works in (the main checkout, or a worktree the user made). */
export type OmhBoundRun = { run: string; root: string }

/** Worktree-run overview shown by an unbound session in the status line / panel and .omh/status.json. */
export type OmhOverview = {
  running: number
  done: number
  alerts: number
  draft: boolean
}

/** A finished PR review the user has not opened yet; the status surfaces show its number. */
export type OmhUnreadReview = { id: string; number: number }

/** One active run in .omh/status.json's summary. */
export type OmhRunSummary = {
  id: string
  goal: string
  done: number
  total: number
  state: 'draft' | 'approved' | 'running' | 'finished'
  /** Tasks/alerts needing attention in this run (0 when none). */
  alerts?: number
  /** Whether the run's recorded lead pane is alive (null when unknown or no lead pane). */
  lead_live?: boolean | null
}

export type OmhQuotaWindow = { name: string; usedPercent: number; resetsAt: string | null; scope: string | null }

export type OmhQuota = {
  provider: string
  checkedAt: number
  windows: OmhQuotaWindow[]
  limitReached: boolean
  error: string | null
  source: string | null
  /** The last read failed (this error); windows are from the read before it, at `checkedAt`. */
  stale?: string | null
  /** When that failed read was made (a stale snapshot's checkedAt is its last good read). */
  triedAt?: number | null
  /** Do not ask the provider again before this time, even when forced (it rate-limited us). */
  retryAt?: number | null
}

// Claude Code's $.state contract. The domain types above are copied from core/types.ts; this
// file is self-contained because the Claude plugin manifest validator rejects imports in a types
// contract. Edit core/types.ts, then run bun scripts/sync.ts.

declare module 'claude-code' {
  interface PluginState {
    'oh-my-herdr': {
      run: Shaped<OmhRunView | null>
      workers: Shaped<Record<string, OmhWorker>>
      quota: Shaped<Record<string, OmhQuota>>
      overview: Shaped<OmhOverview | null>
      reviews: Shaped<OmhUnreadReview[]>
      continueCount: number
      /** Wake-ups not yet sent to the lead, and the last wave state it was told about. Kept here so a reload loses neither. */
      wake: Shaped<OmhWake>
      /** The session's run binding: its files win over .omh/current-run, and its root over this checkout. */
      bound: Shaped<OmhBoundRun | { run: null } | null>
    }
  }
}
