// GENERATED FILE - do not edit; source: /core/runtime.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// The mod's live side: the session's `$`, $.state, the watchers, timers, alerts and wake-ups.
// Module variables reset on every hot reload; `session.start` runs again and calls `init`, which
// rebuilds everything from $.state (kept across reloads) and the .omh/ files.

import type { Engine, Options } from './host'

export type { Options } from './host'

import type { OmhDiagnosis, OmhOverview, OmhQuota, OmhRunSummary, OmhRunView, OmhWorker } from './types'
import { askBlocked, BLOCKED_RECHECK_MS, BLOCKED_RECHECKS, isFalseAlarm } from './blocked-check'
import { type BlockedCheckConfig, displayOf, maxTaskMs, type Config, loadConfig } from './config'
import { backgroundLine, blockedReport, diagnose, excerpt, HINTS } from './diagnose'
import { appendLine, currentRunId, hasText, openRunId, listWorkers, ownsWorker, Paths, readGates, readJson, remove, type Closing, type DispatchFile, writeJson } from './files'
import { agentStatus, paneExists, readScreen, watchArgv } from './backend'
import { isHcPane } from './hc'
import { notify, tabPanes } from './herdr'
import { type OmhStatusFile, type Plan, parsePlan, planningStatusFile, runProgress, runView, SCOUT_RUN, statusFile, type TaskFacts } from './plan'
import { overviewLine } from './progress'
import { parseWorktreeList } from './worktree'
import { mergeProbe, probe, providerOf, providersOf, quotaAllows, quotaFresh, type Provider } from './quota'
import { ACTIVE, newWorker, type SettleEffect, type SettleEvent, step } from './settle'
import { endStatusOf, isSubagentPane, isSubagentWorker, settleStatusOf, subagentIdOf, subagentScreen } from './subagent'
import { alertText, blockedReportText, overtimeText, type RunNote, type RunNotes, type ScoutRow, scoutsText, settleText } from './text'

export function optionsOf(o: Readonly<Record<string, unknown>>): Options {
  const b = (k: string, d: boolean) => (typeof o[k] === 'boolean' ? (o[k] as boolean) : d)
  return {
    display: displayOf(o.display),
    backend: o.backend === 'herdr' || o.backend === 'hc' ? o.backend : 'auto',
    wakeOnSettle: b('wakeOnSettle', true),
    notifyHuman: b('notifyHuman', true),
    autoContinue: b('autoContinue', false),
    autoContinueMax: typeof o.autoContinueMax === 'number' ? o.autoContinueMax : 3,
    verbose: b('verbose', false),
  }
}

export const GRACE_MS = 45_000
export const DEFAULT_STALL_MS = 30_000
/** How long a worker may sit at its prompt with background commands running before the lead is told. */
export const DEFAULT_BACKGROUND_MS = 600_000
/** How soon a wake-up held back by the lead's own turn is tried again (the turn's end sends it at once). */
const HELD_WAKE_MS = 5_000

type Timer = { cancel: () => void }

export const rt = {
  $: null as Engine | null,
  options: optionsOf({}),
  paths: null as Paths | null,
  cfg: null as Config | null,
  cfgError: null as string | null,
  watchPy: '',
  /** The lead's herdr pane (HERDR_PANE_ID), when it runs in herdr. */
  selfPane: null as string | null,
  /** The lead's herdr-core terminal (HC_TERMINAL_ID), when it runs in one (a Herdr app pane, `hc run claude`). */
  selfTerminal: null as string | null,
  watchers: new Map<string, { pane: string; stopped: boolean }>(),
  timers: new Map<string, Timer>(),
  queues: new Map<string, Promise<void>>(),
  wakeTimer: null as Timer | null,
  stallRechecked: new Set<string>(),
  /** The scout state the lead was last woken with (a reload may repeat one wake-up at worst). */
  scoutKey: '',
  /** How each subagent worker's run ended (turn.complete), by agent id; read by diagnosis. */
  subagentEnds: new Map<string, { reason: string; answer: string }>(),
  /** Polls $.subagent?.list() while a subagent worker is out. */
  pollTimer: null as Timer | null,
  /**
   * Queued wake-up text -> a check run when it is sent: null drops it (its worker no longer holds the
   * task). Closures die with a hot reload; the serializable `WakeSpec` kept in $.state.wake does not.
   */
  wakeGuards: new Map<string, () => Promise<string | null>>(),
  /** Pane -> whether it existed when last asked (liveWorkersAll), so dispatch does not ask the backend every time. */
  paneSeen: new Map<string, { at: number; exists: boolean }>(),
  /** Runs this session is opening a worktree lead for: it must not claim the approval it drops for that lead. */
  handingOff: new Set<string>(),
  /** Latest worktree-run overview for an unbound session's status line / panel; null when nothing to show. */
  overview: null as OmhOverview | null,
  /** Cached `git worktree list --porcelain` linked worktree paths for `paths().root` (30 s TTL). */
  worktreeCache: null as { at: number; root: string; linked: Set<string> } | null,
  /** Each agent's version (null: unknown), read once per session by `agentVersions`. */
  versions: null as Record<string, string | null> | null,
}

/**
 * Append one line to .omh/events.jsonl: the hook points for what sits around the mod (an inbox, a
 * bot). Never throws: an event is a nicety.
 */
export async function logEvent(event: string, run: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  try {
    const $ = rt.$
    const p = rt.paths
    if ($ === null || p === null) return
    const session = leadId() ?? 'lead'
    const line = JSON.stringify({ at: new Date(await $.clock.now()).toISOString(), run, event, session, ...detail })
    await appendLine($, `${p.omh}/events.jsonl`, line)
  } catch {
    // never into the caller
  }
}

/** This session's stable identity, written to the worker files it starts (`lead`) and to lead.json: the host's lead address; null outside herdr and hc. */
export function leadId(): string | null {
  return rt.$?.lead?.pane ?? null
}

/** runs/<run>/lead.json: the session bound to the run and the checkout it works in. */
export type LeadFile = { pane: string | null; root?: string }

export async function readLead(run: string): Promise<LeadFile | null> {
  return readJson<LeadFile>(host(), `${paths().run(run)}/lead.json`)
}

/** Whether the pane a lead.json names still exists (an hc terminal is recorded as `hc:<id>`). */
export async function leadLive(pane: string): Promise<boolean> {
  return paneExists(host(), pane).catch(() => false)
}

export async function isClosed(run: string): Promise<boolean> {
  return host().fs.exists(`${paths().run(run)}/closed.json`)
}

/** The live lead another session has bound to `run` (its lead.json pane), or null: no lead.json, closed, this session's own, or its pane gone. */
export async function otherLiveLead(run: string): Promise<string | null> {
  if (await isClosed(run)) return null
  const lead = await readLead(run)
  if (lead === null || lead.pane === null || lead.pane === leadId()) return null
  return (await leadLive(lead.pane)) ? lead.pane : null
}

/**
 * This session's open run (files.openRunId): the bound one, else current-run unless it is closed or another
 * live lead is bound to it (an unbound session never follows a run into somebody else's hands).
 */
export async function openRun(): Promise<string | null> {
  const id = await openRunId(host(), paths())
  return id !== null && paths().boundRun === null && (await otherLiveLead(id)) !== null ? null : id
}

/** The run tasks are dispatched in (files.currentRunId), by the same rule as openRun. */
export async function currentRun(): Promise<string | null> {
  const id = await currentRunId(host(), paths())
  return id !== null && paths().boundRun === null && (await otherLiveLead(id)) !== null ? null : id
}

export function host(): Engine {
  if (rt.$ === null) throw new Error('oh-my-herdr is not bound to a session yet')
  return rt.$
}

export function paths(): Paths {
  if (rt.paths === null) throw new Error('oh-my-herdr has no project paths yet')
  return rt.paths
}

/**
 * Bind this session to `run`, working in `root` (its own checkout, the main one or a worktree the user made):
 * the run's files win over .omh/current-run. .omh stays central. Records the session in
 * runs/<run>/lead.json ({ pane, root }), which /omh runs and the status line read.
 */
export async function bindRun(run: string, root: string): Promise<void> {
  const $ = host()
  const from = paths()
  rt.paths = new Paths(root, from.omh, run)
  await $.state.bound.set(() => ({ run, root }))
  await writeLeadFile(run, root)
  if (from.boundRun !== run) await carryTabs(from, rt.paths)
  await refreshRun()
  await logEvent('bound', run, { root })
}

/** runs/<run>/lead.json: the lead session bound to the run and the checkout it works in. Never throws. */
export async function writeLeadFile(run: string, root: string): Promise<void> {
  try {
    await writeJson(host(), `${paths().run(run)}/lead.json`, { pane: leadId(), root })
  } catch (err) {
    log(`could not write lead.json of ${run}: ${(err as Error).message}`)
  }
}

type TabRecord = { tab: string; root_pane: string; used?: boolean }

/**
 * N4: the omh-workers tabs of the session's current scope (the project's `.omh/tab.json` when unbound, the
 * bound run's `tab.json` otherwise). When the session binds to a run (or rebinds from another), the tabs holding
 * its own workers are carried over to the new run's `runs/<run>/tab.json` (what `paths().tab` points at once
 * bound), so the run's later workers reuse them and they are not orphaned; the rest stay where they are for
 * whoever else uses them. Tabs no longer there are dropped. Carried over rather than closed: the panes still hold live workers.
 */
async function carryTabs(from: Paths, to: Paths): Promise<void> {
  const $ = host()
  try {
    const raw = await readJson<TabRecord | { tabs: TabRecord[] }>($, from.tab)
    const records: TabRecord[] = raw === null ? [] : 'tabs' in raw ? raw.tabs : [raw]
    if (records.length === 0) return
    const mine = Object.values(await workers()).filter(w => w.phase !== 'gone')
    const paneOf = new Set(mine.map(w => w.pane))
    const hasHc = mine.some(w => isHcPane(w.pane))
    const carry: TabRecord[] = []
    const keep: TabRecord[] = []
    for (const r of records) {
      let panes: string[] | null = []
      try {
        panes = await tabPanes($, r.tab)
      } catch {
        panes = [] // unreadable (an hc tab, or herdr away): fall back to the guess below
      }
      if (panes === null) continue // the tab is gone
      if (panes.some(x => paneOf.has(x)) || (panes.length === 0 && hasHc)) carry.push(r)
      else keep.push(r)
    }
    if (carry.length === 0) return
    const there = await readJson<{ tabs: TabRecord[] }>($, to.tab)
    const have = there?.tabs ?? []
    await writeJson($, to.tab, { tabs: [...have, ...carry.filter(r => !have.some(h => h.tab === r.tab))] })
    if (keep.length === 0) await remove($, from.tab)
    else await writeJson($, from.tab, { tabs: keep })
  } catch (err) {
    log(`could not carry the workers tabs over: ${(err as Error).message}`)
  }
}

/**
 * A bound session loses its binding, with one wake-up saying why, when its run was closed from another session or
 * another live session took it over (`/omh approve <run> force` rewrote lead.json). Cheap while nothing changed:
 * a file read, and only a different pane in lead.json asks the backend whether it is alive.
 */
export async function dropLostBinding(): Promise<boolean> {
  const run = paths().boundRun
  if (run === null) return false
  let why: string
  if (await isClosed(run)) why = `was closed from another session`
  else {
    const other = await otherLiveLead(run)
    if (other === null) return false
    why = `was taken over by the session in ${other}`
  }
  await unbindRun()
  await queueWake(`[oh-my-herdr] Run ${run} ${why}: this session no longer leads it. Stop dispatching into it. Draft new work with omh_status action "draft" (a "name") and have the user approve it.`)
  return true
}

/** Unbind the session: it follows .omh/current-run again, in the same checkout. */
export async function unbindRun(): Promise<void> {
  const $ = host()
  const base = paths()
  const was = base.boundRun
  rt.paths = new Paths(base.root, base.omh)
  await $.state.bound.set(() => ({ run: null })) // explicit: a reload must not re-seed it from OMH_RUN
  await refreshRun()
  await logEvent('unbound', was, { root: base.root })
}

export async function config(): Promise<Config> {
  const $ = host()
  try {
    rt.cfg = await loadConfig($, paths().omh)
    rt.cfgError = null
  } catch (err) {
    rt.cfgError = (err as Error).message
    if (rt.cfg === null) throw err
  }
  return rt.cfg
}

const log = (text: string) => rt.$?.ui.log(`oh-my-herdr: ${text}`)

// ------------------------------------------------------------------ workers in $.state

export async function workers(): Promise<Record<string, OmhWorker>> {
  return host().state.workers.get()
}

export async function setWorker(w: OmhWorker): Promise<void> {
  if (w.phase !== 'blocked' && w.blockedHold != null) {
    cancelBlockedTimer(w.name)
    w = { ...w, blockedHold: null }
  }
  await host().state.workers.set(all => ({ ...all, [w.name]: w }))
}

/**
 * Live workers across every run (a file not yet in $.state counts as live), for a global
 * max_concurrent. Workers whose phase is `gone` are left out.
 */
export async function liveWorkersAll(): Promise<number> {
  const $ = host()
  const known = await workers()
  const files = await listWorkers($, paths())
  const now = await $.clock.now()
  let n = 0
  for (const f of files) {
    // Gone for this session only when it is the same pane: another lead may have reused the name.
    const was = known[f.name]
    if (was?.phase === 'gone' && (was.pane === undefined || was.pane === f.pane)) continue
    if (await paneLive(f.pane, now)) n++
  }
  return n
}

const PANE_TTL_MS = 30_000

/** Whether a worker's pane still exists, asked of the backend at most every 30 s; unknown counts as live. */
async function paneLive(pane: string, now: number): Promise<boolean> {
  if (isSubagentPane(pane)) return true // an in-process subagent has no pane to ask
  const seen = rt.paneSeen.get(pane)
  if (seen !== undefined && now - seen.at < PANE_TTL_MS) return seen.exists
  const exists = await paneExists(host(), pane).catch(() => true)
  rt.paneSeen.set(pane, { at: now, exists })
  return exists
}

export async function dropWorker(name: string): Promise<void> {
  cancelBlockedTimer(name)
  await host().state.workers.set(all => {
    const { [name]: _, ...rest } = all
    return rest
  })
}

function stallMsOf(cfg: Config | null, agent: string): number {
  const s = cfg?.agents[agent]?.stall_seconds
  return typeof s === 'number' && s > 0 ? s * 1000 : DEFAULT_STALL_MS
}

function backgroundMsOf(cfg: Config | null, agent: string): number {
  const s = cfg?.agents[agent]?.background_seconds
  return typeof s === 'number' && s > 0 ? s * 1000 : DEFAULT_BACKGROUND_MS
}

/** Run `fn` after every earlier event of the same worker has been handled. Never await this (or feed) for the same worker from inside `fn`: it would wait for itself. */
function serial(name: string, fn: () => Promise<void>): Promise<void> {
  const prev = rt.queues.get(name) ?? Promise.resolve()
  const next = prev.then(fn).catch(err => log(`${name}: ${(err as Error).message}`))
  rt.queues.set(name, next)
  return next
}

export function feed(name: string, event: SettleEvent): Promise<void> {
  return serial(name, () => apply(name, event))
}

/** What the worker's pane (or subagent listing) says now, not what the watcher last heard. */
async function liveStatus(w: OmhWorker): Promise<string> {
  if (isSubagentWorker(w)) {
    const sub = host().subagent
    if (!sub) return 'unknown'
    const listed = await sub.list().catch(() => null)
    return listed === null ? 'unknown' : settleStatusOf(listed.find(a => a.id === subagentIdOf(w))?.status)
  }
  return agentStatus(host(), w.pane).catch(() => 'unknown')
}

/**
 * Re-read a worker's live status and feed it, then a tick: corrects a phase built on a missed
 * transition (a stall that is working, a report that landed unnoticed). Returns the worker after.
 */
export async function recheck(name: string): Promise<{ before: OmhWorker; after: OmhWorker; live: string } | null> {
  let out: { before: OmhWorker; after: OmhWorker; live: string } | null = null
  await serial(name, async () => {
    const before = (await workers())[name]
    if (!before) return
    const live = await liveStatus(before)
    const now = await host().clock.now()
    // A subagent's `done` comes with its answer by turn.complete; the listing alone is not its end.
    if (live !== 'unknown' && live !== 'none' && !(isSubagentWorker(before) && live === 'done')) await apply(name, { kind: 'status', status: live, at: now })
    await apply(name, { kind: 'tick', at: now })
    const after = (await workers())[name] ?? before
    out = { before, after, live }
  })
  return out
}

async function apply(name: string, event: SettleEvent): Promise<void> {
  const $ = host()
  const w = (await workers())[name]
  if (!w) return
  const p = paths()
  const hasResult = w.task !== null && w.run !== null ? await hasText($, p.result(w.run, w.task)) : false
  // About to call it idle without a report: herdr reports an agent back at its prompt as done even while
  // commands it started in the background run (agy), so look at the screen first.
  const rules = rt.cfg?.agents[w.agent]?.background
  const graceOver = event.kind === 'tick' && w.phase === 'checking' && w.checkSince !== null && event.at - w.checkSince >= GRACE_MS
  const background = graceOver && !hasResult && rules !== undefined && !isSubagentWorker(w) && backgroundLine(await readScreen($, w.pane, 40).catch(() => ''), rules) !== null
  const facts = { hasResult, stallMs: stallMsOf(rt.cfg, w.agent), graceMs: GRACE_MS, background, backgroundMs: backgroundMsOf(rt.cfg, w.agent) }
  let cur = w
  const effects: SettleEffect[] = []
  // A task sent out again may come back in the very state the lead was last woken with: that is news.
  if (event.kind === 'dispatch') {
    if (event.run === SCOUT_RUN) rt.scoutKey = ''
    else await $.state.wake.set(s => ({ ...s, settleKey: '' }))
  }
  if (event.kind === 'tick' && cur.phase === 'dispatched' && !cur.sawWorking && cur.dispatchedAt !== null && event.at - cur.dispatchedAt >= facts.stallMs) {
    // The watcher reports changes only: a `working` that came before the dispatch was recorded is
    // never repeated. Ask the pane itself before calling it a stall.
    const live = await liveStatus(cur)
    if (live === 'working' || live === 'blocked') {
      const s = step(cur, { kind: 'status', at: event.at, status: live }, facts)
      cur = s.worker
      effects.push(...s.effects)
    }
  }
  const s = step(cur, event, facts)
  let worker = s.worker
  effects.push(...s.effects)
  const wasHeld = w.blockedHold != null
  const bc = blockedCheckCfg()
  const enteredBlocked = effects.some(e => e.type === 'alert' && e.phase === 'blocked')
  // Set the hold in the same state write that enters `blocked` so no UI snapshot sees an unjudged alert.
  if (enteredBlocked && bc !== null && !isSubagentWorker(worker)) {
    const now = await $.clock.now()
    worker = { ...worker, blockedHold: { id: `${now}-${++holdSeq}`, checks: 0, nextAt: now + BLOCKED_RECHECK_MS } }
  }
  if (wasHeld && worker.phase !== 'blocked') cancelBlockedTimer(name)
  await setWorker(worker)
  if (wasHeld && worker.phase !== 'blocked' && event.kind !== 'dispatch') {
    await logEvent('blocked_check', w.run, { worker: w.name, task: w.task, check: w.blockedHold!.checks, result: 'recovered' })
  }
  for (const effect of effects) await perform(worker, effect)
  if (effects.length > 0 || w.phase !== worker.phase) await refreshRun()
}

async function perform(w: OmhWorker, effect: SettleEffect): Promise<void> {
  const $ = host()
  switch (effect.type) {
    case 'timer': {
      rt.timers.get(`tick:${w.name}`)?.cancel()
      rt.timers.set(
        `tick:${w.name}`,
        $.clock.after(effect.ms + 250, () => {
          rt.timers.delete(`tick:${w.name}`)
          void (async () => feed(w.name, { kind: 'tick', at: await host().clock.now() }))()
        }),
      )
      return
    }
    case 'overtime': {
      rt.timers.get(`overtime:${w.name}`)?.cancel()
      rt.timers.set(
        `overtime:${w.name}`,
        $.clock.after(effect.ms + 250, () => {
          rt.timers.delete(`overtime:${w.name}`)
          void (async () => feed(w.name, { kind: 'tick', at: await host().clock.now() }))()
        }),
      )
      return
    }
    case 'overtime-cancel':
      rt.timers.get(`overtime:${w.name}`)?.cancel()
      rt.timers.delete(`overtime:${w.name}`)
      return
    case 'recovered':
      rt.stallRechecked.delete(w.name)
      await setOutcome(w, null, null)
      return
    case 'settled':
      rt.stallRechecked.delete(w.name)
      await setOutcome(w, 'finished', null)
      if (w.run === SCOUT_RUN) await maybeScoutsSettled()
      else if (!(await maybeWaveSettled())) await maybeBlockedReport(w)
      return
    case 'alert':
      await onAlert(w, effect.phase)
      return
  }
}

async function setOutcome(w: OmhWorker, outcome: string | null, diag: string | null): Promise<void> {
  if (w.run === null || w.task === null) return
  const $ = host()
  const file = paths().dispatch(w.run, w.task)
  const d = await readJson<DispatchFile>($, file)
  if (d && d.worker === w.name) await writeJson($, file, { ...d, outcome, diagnose: diag })
}

// ------------------------------------------------------------------ alerts and diagnosis

export async function diagnoseWorker(w: OmhWorker): Promise<OmhDiagnosis> {
  const $ = host()
  const cfg = rt.cfg
  const screen = isSubagentWorker(w) ? await subagentScreenOf(w) : w.phase === 'gone' ? '' : await readScreen($, w.pane, 80).catch(() => '')
  const hasResult = w.task !== null && w.run !== null ? await hasText($, paths().result(w.run, w.task)) : false
  let quotaExhausted: string | null = null
  const profile = cfg?.profiles[w.profile]
  if (cfg && profile) {
    const provider = providerOf(profile)
    if (provider !== null) await refreshQuota([provider], false)
    const allowed = quotaAllows({ ...cfg, quota: { ...cfg.quota, onUnknown: 'allow' } }, await $.state.quota.get(), w.profile)
    if (allowed !== true) quotaExhausted = allowed
  }
  return diagnose({
    agent: w.agent,
    phase: w.phase,
    screen,
    hasResult,
    quotaExhausted,
    background: backgroundLine(screen, cfg?.agents[w.agent]?.background),
    ...(cfg?.agents[w.agent]?.diagnose !== undefined && { rules: cfg.agents[w.agent]!.diagnose! }),
    at: await $.clock.now(),
  })
}

function blockedCheckCfg(): BlockedCheckConfig | null {
  return rt.cfg?.blockedCheck?.enabled === true ? rt.cfg.blockedCheck : null
}

function cancelBlockedTimer(name: string): void {
  rt.timers.get(`blocked:${name}`)?.cancel()
  rt.timers.delete(`blocked:${name}`)
}

/** Tells apart two blocked episodes of one task that start in the same millisecond. */
let holdSeq = 0

type BlockedRef = Pick<OmhWorker, 'name' | 'pane' | 'task' | 'dispatchedAt' | 'blockedHold'>

function sameBlockedHold(cur: OmhWorker | undefined, ref: BlockedRef): cur is OmhWorker {
  return (
    cur !== undefined &&
    cur.pane === ref.pane &&
    cur.task === ref.task &&
    cur.dispatchedAt === ref.dispatchedAt &&
    cur.phase === 'blocked' &&
    cur.blockedHold != null &&
    cur.blockedHold.id === ref.blockedHold?.id
  )
}

function armBlockedRecheck(w: OmhWorker, delay: number): void {
  if (w.blockedHold == null || w.phase !== 'blocked') return
  cancelBlockedTimer(w.name)
  const key = `blocked:${w.name}`
  const timer: Timer = host().clock.after(Math.max(0, delay), () => {
    if (rt.timers.get(key) === timer) rt.timers.delete(key)
    void serial(w.name, () => runBlockedRecheck(w))
  })
  rt.timers.set(key, timer)
}

/**
 * Alert about a held worker by the normal path, then end its hold. The hold and its armed re-check go
 * last: if anything before throws, or a reload comes between, the re-check alerts again. A repeated
 * alert is better than a lost one.
 */
async function releaseBlockedAlert(ref: OmhWorker): Promise<void> {
  const diag = await diagnoseWorker(ref)
  let cur = (await workers())[ref.name]
  if (!sameBlockedHold(cur, ref)) return
  const alerted: OmhWorker = { ...cur, diagnosis: diag }
  await setWorker(alerted)
  await setOutcome(alerted, 'blocked', `${diag.verdict}: ${diag.evidence}`.slice(0, 300))
  await raise(alerted, 'blocked', diag)
  cur = (await workers())[ref.name]
  if (!sameBlockedHold(cur, ref)) return
  await setWorker({ ...cur, blockedHold: null })
  cancelBlockedTimer(ref.name)
  await refreshRun()
}

/** Ask Jev about a held blocked worker; hold and schedule a re-check on a false alarm, else alert. */
async function judgeBlocked(ref: OmhWorker, bc: BlockedCheckConfig, checkNum: number): Promise<void> {
  const $ = host()
  const screen = await readScreen($, ref.pane, 80).catch(() => '')
  let cur = (await workers())[ref.name]
  if (!sameBlockedHold(cur, ref)) return
  const answer = await askBlocked($, bc, { agent: cur.agent, screen })
  cur = (await workers())[ref.name]
  if (!sameBlockedHold(cur, ref)) return
  if (blockedCheckCfg() !== null && answer.ok && isFalseAlarm(answer, bc)) {
    await logEvent('blocked_check', cur.run, { worker: cur.name, task: cur.task, check: checkNum, probability: answer.probability, result: 'held' })
    const now = await $.clock.now()
    const updated: OmhWorker = { ...cur, blockedHold: { id: cur.blockedHold!.id, checks: checkNum, nextAt: now + BLOCKED_RECHECK_MS } }
    await setWorker(updated)
    armBlockedRecheck(updated, BLOCKED_RECHECK_MS)
    return
  }
  await logEvent('blocked_check', cur.run, {
    worker: cur.name,
    task: cur.task,
    check: checkNum,
    ...(answer.ok ? { probability: answer.probability } : { reason: answer.reason }),
    result: answer.ok ? 'raised' : 'error',
  })
  await releaseBlockedAlert(cur)
}

/** Timer callback (inside serial): check live status first, then re-judge or alert after BLOCKED_RECHECKS. */
async function runBlockedRecheck(ref: BlockedRef): Promise<void> {
  const $ = host()
  let cur = (await workers())[ref.name]
  if (!sameBlockedHold(cur, ref)) return
  armBlockedRecheck(cur, BLOCKED_RECHECK_MS) // this one's timer is spent: should the check throw, look again
  const live = await liveStatus(cur)
  cur = (await workers())[ref.name]
  if (!sameBlockedHold(cur, ref)) return
  if (live !== 'blocked' && live !== 'unknown' && live !== 'none') {
    await apply(cur.name, { kind: 'status', status: live, at: await $.clock.now() })
    return
  }
  const nextCheck = cur.blockedHold!.checks + 1
  const bc = blockedCheckCfg()
  if (bc === null || nextCheck >= BLOCKED_RECHECKS) {
    await logEvent('blocked_check', cur.run, { worker: cur.name, task: cur.task, check: nextCheck, reason: bc === null ? 'check-disabled' : 'recheck-limit', result: 'raised' })
    await releaseBlockedAlert(cur)
    return
  }
  await judgeBlocked(cur, bc, nextCheck)
}

async function onAlert(w: OmhWorker, phase: 'blocked' | 'stalled' | 'idle-no-result' | 'gone' | 'overtime'): Promise<void> {
  const $ = host()
  // `apply` decided whether to hold; the config may have been reloaded since, so go by the hold alone.
  if (phase === 'blocked' && w.blockedHold != null) {
    const bc = blockedCheckCfg()
    armBlockedRecheck(w, BLOCKED_RECHECK_MS) // a judgement that throws must not leave the hold silent for good
    await (bc === null ? releaseBlockedAlert(w) : judgeBlocked(w, bc, 0))
    return
  }
  if (phase === 'overtime') {
    // Overtime is not a failure to diagnose: the worker is running, just long. Build it directly and
    // skip diagnoseWorker, whose quota refresh and `unknown` retry would only add noise.
    const cur = (await workers())[w.name]
    if (!cur) return
    const at = await $.clock.now()
    const out = cur.dispatchedAt !== null ? Math.max(0, at - cur.dispatchedAt) : 0
    const diag: OmhDiagnosis = { verdict: 'overtime', evidence: `out ${Math.round(out / 60_000)}m, limit ${Math.round(cur.overtimeMs / 60_000)}m`, hint: HINTS.overtime, at }
    await setWorker({ ...cur, diagnosis: diag })
    await setOutcome(cur, 'overtime', `${diag.verdict}: ${diag.evidence}`.slice(0, 300))
    await raise(cur, 'overtime', diag)
    return
  }
  const diag = await diagnoseWorker(w)
  let cur = (await workers())[w.name]
  if (!cur) return
  await setWorker({ ...cur, diagnosis: diag })
  await setOutcome(cur, phase, `${diag.verdict}: ${diag.evidence}`.slice(0, 300))

  if (diag.verdict === 'finished-late') {
    // Alerts are raised from inside this worker's queue (apply → perform): go on with apply, since
    // feed would queue behind the very event that is waiting for it and block the worker for good.
    await apply(w.name, { kind: 'tick', at: await $.clock.now() })
    cur = (await workers())[w.name]
    if (!cur || cur.phase !== phase) return
  }
  // A stall with nothing recognisable on screen often clears by itself (a slow start): look once
  // more after another stall period before calling the lead.
  if (phase === 'stalled' && diag.verdict === 'unknown' && !rt.stallRechecked.has(w.name)) {
    rt.stallRechecked.add(w.name)
    rt.timers.get(`stall:${w.name}`)?.cancel()
    rt.timers.set(
      `stall:${w.name}`,
      $.clock.after(stallMsOf(rt.cfg, w.agent), () => {
        void serial(w.name, async () => {
          let again = (await workers())[w.name]
          if (again?.phase !== 'stalled') return
          const live = await liveStatus(again)
          if (live === 'working' || live === 'blocked') {
            await apply(w.name, { kind: 'status', status: live, at: await host().clock.now() })
            again = (await workers())[w.name]
          }
          if (again?.phase === 'stalled') await raise(again, 'stalled', await diagnoseWorker(again))
        })
      }),
    )
    return
  }
  await raise(cur, phase, diag)
}

async function raise(w: OmhWorker, phase: string, diag: OmhDiagnosis): Promise<void> {
  const $ = host()
  if (rt.options.notifyHuman) {
    await notify($, `omh: ${w.name} ${phase}`, `${w.task ?? ''} ${diag.verdict}: ${diag.evidence}`.trim().slice(0, 200), 'request')
  }
  const screen =
    diag.verdict === 'unknown' ? diag.evidence : isSubagentWorker(w) ? excerpt(await subagentScreenOf(w), 10) : excerpt(await readScreen($, w.pane, 40).catch(() => ''), 10)
  await logEvent('alert', w.run, { worker: w.name, task: w.task, phase, verdict: diag.verdict })
  if (phase === 'overtime') {
    const text = overtimeText(w, screen, await $.clock.now())
    // The phase stays `running`, so the worker guard cannot carry it: the overtime guard is its own.
    const spec: WakeSpec = { kind: 'overtime', name: w.name, task: w.task, due: w.overtimeAt }
    await queueWake(text, overtimeGuard(spec, text), spec)
  } else {
    // Stale by send time (the task moved to another worker, or this one was torn down): dropped.
    await queueWake(alertText(w, phase, diag, screen), async () => {
      const cur = (await workers())[w.name]
      if (!cur || cur.task !== w.task) return null
      if (phase !== 'gone' && cur.phase !== phase) return null
      return alertText(cur, phase, diag, screen)
    }, { kind: 'worker', name: w.name, task: w.task, phase })
  }
  // An alert can be the last thing the wave (or the scouts) was waiting on.
  await (w.run === SCOUT_RUN ? maybeScoutsSettled() : maybeWaveSettled())
}

/** Scouts have no wave: wake the lead once none is still busy, listing every scout not yet collected. */
async function maybeScoutsSettled(): Promise<void> {
  const $ = host()
  const rows = await scoutRows()
  if (rows === null) return
  const key = rows.map(r => `${r.id}=${r.state}`).sort().join(',')
  if (rt.scoutKey === key) return
  rt.scoutKey = key
  if (rt.options.notifyHuman) await notify($, 'omh: scouts back', `${rows.filter(r => r.state === 'reported').length}/${rows.length} reported`, 'done')
  const spec: WakeSpec = { kind: 'scouts' }
  await queueWake(scoutsText(rows), scoutsGuard, spec)
}

/** The scouts not yet collected, or null when there is none or one is still busy. */
async function scoutRows(): Promise<ScoutRow[] | null> {
  const $ = host()
  const p = paths()
  const out = Object.values(await workers()).filter(w => w.run === SCOUT_RUN && w.task !== null)
  if (out.length === 0) return null
  if (out.some(w => ACTIVE.has(w.phase) && w.phase !== 'stalled')) return null // like a wave: a blocked scout may still finish
  const rows: ScoutRow[] = []
  for (const w of out) {
    const reported = await hasText($, p.result(SCOUT_RUN, w.task!))
    rows.push({
      id: w.task!,
      worker: `${w.name} (${w.profile})`,
      state: reported ? 'reported' : w.phase,
      detail: reported ? 'result.md written' : w.diagnosis ? `${w.diagnosis.verdict}: ${w.diagnosis.evidence}` : '',
    })
  }
  return rows
}

/** The check a scouts wake-up runs when sent: dropped once every scout is collected, or while one is out again. */
async function scoutsGuard(): Promise<string | null> {
  const rows = await scoutRows()
  return rows === null ? null : scoutsText(rows)
}

// ------------------------------------------------------------------ the wave and waking

export async function loadPlan(run: string): Promise<Plan | null> {
  const $ = host()
  const raw = await readJson<unknown>($, paths().plan(run))
  if (raw === null) return null
  const parsed = parsePlan(raw, rt.cfg ? Object.keys(rt.cfg.categories) : [])
  if ('plan' in parsed) return parsed.plan
  // An invalid plan on disk still draws: keep what parses.
  const loose = raw as Plan
  return Array.isArray(loose.waves) ? loose : null
}

/** Rebuild the run view from the files and the workers; returns it. */
export async function refreshRun(): Promise<OmhRunView | null> {
  const $ = host()
  if (await dropLostBinding()) return refreshRun()
  const p = paths()
  const id = await currentRun()
  const plan = id === null ? null : await loadPlan(id)
  if (id === null || plan === null) {
    await $.state.run.set(() => null)
    await publishStatus(null, await planningStatus())
    return null
  }
  const gates = await readGates($, p, id)
  const ws = await workers()
  const facts = new Map<string, TaskFacts>()
  for (const wave of plan.waves) {
    for (const t of wave.tasks) {
      const d = await readJson<DispatchFile>($, p.dispatch(id, t.id))
      const verified = await readJson<Closing>($, p.verified(id, t.id))
      const abandoned = await readJson<Closing>($, p.abandoned(id, t.id))
      const holder = Object.values(ws).find(w => w.run === id && w.task === t.id)
      const phase = holder ? holder.phase : null
      facts.set(t.id, {
        dispatched: d !== null,
        hasResult: await hasText($, p.result(id, t.id)),
        verified: verified !== null,
        abandoned: abandoned !== null,
        worker: d?.worker ?? null,
        profile: d?.profile ?? null,
        phase: phase === 'idle' ? null : phase,
        note: verified?.quality ?? abandoned?.quality ?? (holder?.diagnosis ? `${holder.diagnosis.verdict}` : null),
      })
    }
  }
  const view = runView(id, p.run(id), plan, gates, tid => facts.get(tid)!)
  await $.state.run.set(() => view)
  await publishStatus(view)
  return view
}

/** The status file of a current run with no plan.json yet: its plan drafted, or approved; null when there is none. */
async function planningStatus(): Promise<OmhStatusFile | null> {
  const $ = host()
  const p = paths()
  const run = await openRun()
  if (run === null) return null
  const drafting = await hasText($, p.draft(run))
  if (!drafting && !(await hasText($, p.planMd(run)))) return null
  const text = drafting ? await $.fs.read(p.draft(run)) : await $.fs.read(p.planMd(run))
  const goal = goalOf(text, run)
  return planningStatusFile(run, goal, drafting ? 'draft' : 'approved', new Date(await $.clock.now()))
}

/** A run's first non-blank line without its heading marks: its goal when no plan.json says it. */
function goalOf(text: string, fallback: string): string {
  const line = text.trim().split('\n').find(l => l.trim() !== '')
  return line ? line.replace(/^#+\s*/, '').trim() || fallback : fallback
}

/** The summary row for the run this session refreshed, or null when it has nothing to show. */
function currentSummary(view: OmhRunView | null, file: OmhStatusFile | null): OmhRunSummary | null {
  if (view !== null) {
    const total = view.waves.reduce((n, w) => n + w.tasks.length, 0)
    const done = view.waves.filter(w => w.gatePassed).reduce((n, w) => n + w.tasks.length, 0)
    const alerts = runProgress(view)?.alerts ?? 0
    return { id: view.id, goal: view.goal, done, total, state: view.current === null ? 'finished' : 'running', alerts }
  }
  if (file !== null) {
    const state = file.stage === 'draft' ? 'draft' : file.stage === 'approved' ? 'approved' : 'running'
    return { id: file.run, goal: file.goal, done: file.done, total: file.total, state, alerts: file.alerts }
  }
  return null
}

/** A run's row in .omh/status.json, from its own files: draft, approved, running or finished. */
async function runSummary($: Engine, p: Paths, id: string): Promise<OmhRunSummary | null> {
  const finished = await $.fs.exists(`${p.run(id)}/finished.json`)
  const file = await readJson<OmhStatusFile>($, p.runStatus(id))
  if (!finished && file !== null && typeof file.run === 'string') {
    const state = file.stage === 'draft' ? 'draft' : file.stage === 'approved' ? 'approved' : 'running'
    return { id, goal: file.goal, done: file.done, total: file.total, state, alerts: typeof file.alerts === 'number' ? file.alerts : 0 }
  }
  const plan = await readJson<Plan>($, p.plan(id))
  if (plan !== null && Array.isArray(plan.waves)) {
    const gates = await readGates($, p, id)
    const waves = plan.waves.filter(w => Array.isArray(w.tasks))
    const total = waves.reduce((n, w) => n + w.tasks.length, 0)
    const done = waves.filter(w => gates.has(w.id)).reduce((n, w) => n + w.tasks.length, 0)
    const state = finished || (total > 0 && done >= total) ? 'finished' : 'running'
    return { id, goal: typeof plan.goal === 'string' && plan.goal.trim() !== '' ? plan.goal : id, done, total, state, alerts: typeof file?.alerts === 'number' ? file.alerts : 0 }
  }
  if (await hasText($, p.planMd(id))) {
    return { id, goal: goalOf(await $.fs.read(p.planMd(id)).catch(() => ''), id), done: 0, total: 0, state: finished ? 'finished' : 'approved', alerts: 0 }
  }
  if (await hasText($, p.draft(id))) {
    return { id, goal: goalOf(await $.fs.read(p.draft(id)).catch(() => ''), id), done: 0, total: 0, state: finished ? 'finished' : 'draft', alerts: 0 }
  }
  return null
}

/**
 * What the board cannot draw: this session's own run while it has no plan.json and, for a session bound to
 * no run (a bound lead sees only its own), the open runs other sessions lead. A finished one is listed
 * while its worktree is still there.
 */
export async function runNotes(): Promise<RunNotes> {
  const $ = host()
  const p = paths()
  const now = await $.clock.now()
  const mine = await openRun()
  let own: RunNote | null = null
  const others: RunNote[] = []
  const entries = await $.fs.list(p.runs).catch(() => [])
  for (const { name: id, kind } of entries) {
    if (kind !== 'dir' || id === SCOUT_RUN || (await $.fs.exists(`${p.run(id)}/closed.json`))) continue
    if (id !== mine && p.boundRun !== null) continue
    const opening = rt.handingOff.has(id)
    const lead = await readJson<LeadFile>($, `${p.run(id)}/lead.json`)
    if (id !== mine && !lead?.pane && !opening) continue // nobody works it
    if (id === mine && (await $.fs.exists(p.plan(id)))) continue // the board draws it
    const s = await runSummary($, p, id)
    if (s === null) continue
    const root = lead?.root ?? null
    if (id !== mine && s.state === 'finished' && (root === null || trimPath(root) === trimPath(p.root) || !(await $.fs.exists(root)))) continue
    // A draft of this session's own run is newer than what its status file last said.
    const state = id !== mine ? s.state : (await hasText($, p.draft(id))) ? 'draft' : 'approved'
    const note: RunNote = {
      id,
      goal: s.goal,
      state,
      done: s.done,
      total: s.total,
      alerts: s.alerts ?? 0,
      opening,
      plan: p.planMd(id),
      lead: lead?.pane ?? null,
      live: lead?.pane ? await cachedLeadLive($, lead.pane, now) : null,
      root,
    }
    if (id === mine) own = note
    else others.push(note)
  }
  return { own, others: others.sort((a, b) => (a.id < b.id ? -1 : 1)) }
}

const trimPath = (s: string) => s.replace(/\/+$/, '') || '/'

/** Linked git worktree paths for `root` (excluding the main checkout), cached for PANE_TTL_MS. */
async function linkedWorktrees($: Engine, root: string, now: number): Promise<Set<string>> {
  const normRoot = trimPath(root)
  const cached = rt.worktreeCache
  if (cached !== null && cached.root === normRoot && now - cached.at < PANE_TTL_MS) return cached.linked
  const res = await $.process.run(['git', '-C', root, 'worktree', 'list', '--porcelain'], { timeoutMs: 10_000 }).catch(() => null)
  const linked = new Set<string>()
  if (res !== null && res.exitCode === 0) {
    const entries = parseWorktreeList(res.stdout)
    // Entry 0 is the main working tree; 1..n are linked worktrees.
    for (const e of entries.slice(1)) {
      if (e.bare || e.prunable) continue
      linked.add(trimPath(e.path))
    }
  }
  rt.worktreeCache = { at: now, root: normRoot, linked }
  return linked
}

async function cachedLeadLive($: Engine, pane: string, now: number): Promise<boolean> {
  if (pane === leadId()) return true
  const seen = rt.paneSeen.get(pane)
  if (seen !== undefined && now - seen.at < PANE_TTL_MS) return seen.exists
  const exists = await paneExists($, pane).catch(() => true) // unknown is not dead: no false alarm
  rt.paneSeen.set(pane, { at: now, exists })
  return exists
}

function overviewEqual(a: OmhOverview | null, b: OmhOverview | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return a.running === b.running && a.done === b.done && a.alerts === b.alerts && a.draft === b.draft
}

/** Keep the overview this session shows, and publish it when it changed so the host redraws, whoever refreshed it. */
async function showOverview(next: OmhOverview | null): Promise<void> {
  rt.overview = next
  const cell = rt.$?.state.overview
  if (cell !== undefined && !overviewEqual(await cell.get(), next)) await cell.set(() => next)
}

function stripUpdatedAt(v: OmhStatusFile | null): string | null {
  if (v === null) return null
  const { updated_at: _, ...rest } = v
  return JSON.stringify(rest)
}

async function writeStatusIfChanged($: Engine, path: string, next: OmhStatusFile, existing?: OmhStatusFile | null): Promise<void> {
  const prev = existing !== undefined ? existing : await readJson<OmhStatusFile>($, path)
  if (stripUpdatedAt(prev) === stripUpdatedAt(next)) return
  await writeJson($, path, next)
}

/**
 * Scan every non-closed run under .omh/runs to build both the `runs` summary list and the
 * worktree-run `overview` counts.
 */
async function scanRuns(
  $: Engine,
  p: Paths,
  current: OmhRunSummary | null,
  now: number,
  preservedDraft: boolean,
): Promise<{ rows: OmhRunSummary[]; overview: OmhOverview }> {
  let entries: { name: string; kind: string }[] = []
  try {
    entries = await $.fs.list(p.runs)
  } catch {
    // no runs yet
  }
  const openIds: string[] = []
  const leads = new Map<string, LeadFile | null>()
  let needWorktrees = false
  const mainFromOmh = p.omh.endsWith('/.omh') ? trimPath(p.omh.slice(0, -'/.omh'.length)) : null
  for (const entry of entries) {
    if (entry.kind !== 'dir' || entry.name === SCOUT_RUN) continue
    if (await $.fs.exists(`${p.run(entry.name)}/closed.json`)) continue
    openIds.push(entry.name)
    const lead = await readJson<LeadFile>($, `${p.run(entry.name)}/lead.json`)
    leads.set(entry.name, lead)
    if (lead?.root && (mainFromOmh === null || trimPath(lead.root) !== mainFromOmh)) needWorktrees = true
  }
  const linked = needWorktrees ? await linkedWorktrees($, p.root, now) : new Set<string>()

  const rows: OmhRunSummary[] = []
  let running = 0
  let done = 0
  let alerts = 0

  for (const id of openIds) {
    const base = current !== null && current.id === id ? current : await runSummary($, p, id)
    if (base === null) continue
    const lead = leads.get(id) ?? null
    const runAlerts = base.alerts ?? 0
    const leadLive: boolean | null =
      base.state !== 'finished' && lead?.pane ? await cachedLeadLive($, lead.pane, now) : null
    const row: OmhRunSummary = { ...base, alerts: runAlerts, lead_live: leadLive }

    const isLinked = typeof lead?.root === 'string' && lead.root !== '' && linked.has(trimPath(lead.root))
    if (isLinked) {
      if (row.state === 'finished') {
        if (await $.fs.exists(lead!.root!)) done++
      } else if (row.state === 'running' || row.state === 'approved') {
        running++
        if (runAlerts > 0 || leadLive === false) alerts++
      }
    }
    if (row.state !== 'finished') rows.push(row)
  }

  if (
    current !== null &&
    current.state !== 'finished' &&
    !rows.some(r => r.id === current.id) &&
    !(await $.fs.exists(`${p.run(current.id)}/closed.json`))
  ) {
    rows.push({ ...current, alerts: current.alerts ?? 0, lead_live: leadId() !== null ? true : null })
  }
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  let draft = preservedDraft
  if (p.boundRun === null) {
    const open = await openRun()
    draft = open !== null && (await hasText($, p.draft(open)))
  }

  return { rows, overview: { running, done, alerts, draft } }
}

/**
 * Write the run's own status under runs/<run>/ and .omh/status.json: the current/bound run's fields
 * (so claudecode/statusline/omh-wave keeps working) plus every active run and the worktree overview.
 * Skips writing when nothing other than `updated_at` changed; removes the file when there is nothing to show.
 */
async function publishStatus(view: OmhRunView | null, planning: OmhStatusFile | null = null): Promise<void> {
  const $ = host()
  const p = paths()
  const now = await $.clock.now()
  const file = view === null ? planning : statusFile(view, new Date(now))
  const run = file?.run ?? view?.id ?? null
  try {
    if (run !== null) {
      if (file === null) {
        if (await $.fs.exists(p.runStatus(run))) await remove($, p.runStatus(run))
      } else {
        await writeStatusIfChanged($, p.runStatus(run), file)
      }
    }
    const { rows, overview } = await scanRuns($, p, currentSummary(view, file), now, false)
    // Read after the scan: another session may have written meanwhile, and a bound one keeps what the unbound one put there.
    const existing = await readJson<OmhStatusFile>($, p.status)
    if (p.boundRun !== null) overview.draft = existing?.overview?.draft === true
    const hasOverview = overview.running > 0 || overview.done > 0 || overview.alerts > 0 || overview.draft
    const ovLine = overviewLine(overview)

    if (p.boundRun !== null) {
      await showOverview(null)
      // The top-level fields of the summary belong to an unbound session (the main checkout's run);
      // a bound one keeps `runs` and `overview` current without clobbering the unbound session's draft.
      if (existing === null) {
        if (rows.length > 0 || hasOverview) {
          await writeJson($, p.status, { ...emptyStatus(now), ...(ovLine !== null && { line: ovLine }), overview, runs: rows })
        }
      } else if ((existing.run === '' || existing.run === p.boundRun) && rows.length === 0 && !hasOverview) {
        await remove($, p.status)
      } else if (existing.run === '' || existing.run === p.boundRun) {
        await writeStatusIfChanged($, p.status, { ...emptyStatus(now), line: ovLine ?? '', overview, runs: rows }, existing)
      } else {
        await writeStatusIfChanged($, p.status, { ...existing, overview, runs: rows }, existing)
      }
      return
    }

    // Unbound session: if it is actively working a local plan.json (legacy single-run flow), keep
    // single-run progress; otherwise show the worktree-run overview.
    if (view !== null) {
      await showOverview(null)
      if (file === null && rows.length === 0 && !hasOverview) {
        if (existing !== null) await remove($, p.status)
        return
      }
      await writeStatusIfChanged($, p.status, { ...(file ?? emptyStatus(now)), overview, runs: rows }, existing)
      return
    }

    await showOverview(hasOverview ? overview : null)
    if (!hasOverview && rows.length === 0) {
      if (existing !== null) await remove($, p.status)
      return
    }
    const base = file ?? emptyStatus(now)
    const next: OmhStatusFile = { ...base, line: ovLine ?? base.line, overview, runs: rows }
    await writeStatusIfChanged($, p.status, next, existing)
  } catch {
    // The status line is a nicety; a failed write must not stop the run.
  }
}

/**
 * Refresh the unbound worktree-run overview on the 7 s poll. Cheap when idle; writes .omh/status.json
 * and returns true only when the overview changed.
 */
export async function refreshOverview(): Promise<boolean> {
  const $ = rt.$
  const p = rt.paths
  if ($ === null || p === null || p.boundRun !== null) return false
  if ((await currentRun()) !== null) return false
  const before = rt.overview
  await publishStatus(null, await planningStatus())
  return !overviewEqual(before, rt.overview)
}

/** A summary with no run of its own at the top: only `runs` carries anything. */
function emptyStatus(now: number): OmhStatusFile {
  return { version: 1, run: '', goal: '', wave: 0, waves: 0, done: 0, total: 0, alerts: 0, wave_done: 0, wave_total: 0, line: '', updated_at: new Date(now).toISOString() }
}

/** A task handed back as BLOCKED while the rest of its wave still runs: tell the lead now. */
async function maybeBlockedReport(w: OmhWorker): Promise<void> {
  if (w.run === null || w.task === null) return
  const reason = blockedReport(await host().fs.read(paths().result(w.run, w.task)).catch(() => ''))
  if (reason === null) return
  await logEvent('blocked_report', w.run, { worker: w.name, task: w.task })
  const text = blockedReportText(w, reason)
  const spec: WakeSpec = { kind: 'blocked-report', name: w.name, run: w.run, task: w.task, dispatchedAt: w.dispatchedAt }
  await queueWake(text, blockedReportGuard(spec, text), spec)
}

/** Dropped once the task is out again, closed, or listed in its settled wave's own wake-up. */
function blockedReportGuard(spec: Extract<WakeSpec, { kind: 'blocked-report' }>, text: string): () => Promise<string | null> {
  return async () => {
    const cur = (await workers())[spec.name]
    if (!cur || cur.task !== spec.task || cur.dispatchedAt !== spec.dispatchedAt || cur.phase !== 'finished') return null
    const $ = host()
    const p = paths()
    if ((await $.fs.exists(p.verified(spec.run, spec.task))) || (await $.fs.exists(p.abandoned(spec.run, spec.task)))) return null
    return text
  }
}

/** Wake the lead once when the current wave has nothing out any more; true when it has (woken now or before). */
async function maybeWaveSettled(): Promise<boolean> {
  const $ = host()
  const view = await refreshRun()
  if (view === null || view.current === null) return false
  const wave = view.waves.find(w => w.id === view.current)!
  const dispatched = wave.tasks.filter(t => t.status !== 'pending')
  if (dispatched.length === 0) return false
  if (dispatched.some(t => t.status === 'working' || t.status === 'blocked')) return false
  const key = `${view.id}:${wave.id}:${dispatched.map(t => `${t.id}=${t.status}`).join(',')}`
  if ((await $.state.wake.get()).settleKey === key) return true
  await $.state.wake.set(w => ({ ...w, settleKey: key }))
  if (rt.options.notifyHuman) {
    const pending = wave.tasks.length - dispatched.length
    await notify($, `omh: wave ${wave.id} settled`, `${dispatched.length} task(s) back${pending > 0 ? `, ${pending} not dispatched` : ''}`, 'done')
  }
  await logEvent('wave_settled', view.id, { wave: wave.id, tasks: dispatched.map(t => `${t.id}=${t.status}`) })
  // Rebuilt from the live state when sent; dropped if a task was re-dispatched meanwhile.
  const spec: WakeSpec = { kind: 'wave', run: view.id, wave: wave.id }
  await queueWake(settleText(view, wave, await workers()), waveGuard(spec), spec)
  return true
}

/** The check a wave settle wake-up runs when sent: its text rebuilt from the live state, or null when a task is out again or the wave's gate has passed. */
function waveGuard(spec: Extract<WakeSpec, { kind: 'wave' }>): () => Promise<string | null> {
  return async () => {
    const now = await refreshRun()
    const w = now?.waves.find(x => x.id === spec.wave)
    if (!now || now.id !== spec.run || !w || w.gatePassed) return null
    const out = w.tasks.filter(t => t.status !== 'pending')
    if (out.length === 0 || out.some(t => t.status === 'working' || t.status === 'blocked')) return null
    return settleText(now, w, await workers())
  }
}

/** The check an overtime wake-up runs when sent: the same due time is still in force and the worker is still out. */
function overtimeGuard(spec: Extract<WakeSpec, { kind: 'overtime' }>, text: string): () => Promise<string | null> {
  return async () => {
    const cur = (await workers())[spec.name]
    if (!cur || cur.task !== spec.task || cur.overtimeAt !== spec.due) return null
    if (cur.phase !== 'dispatched' && cur.phase !== 'running') return null
    return text
  }
}

/** The check an alert wake-up runs after a reload: kept while the worker still holds the task in the phase it alerted on. */
function workerGuard(spec: Extract<WakeSpec, { kind: 'worker' }>, text: string): () => Promise<string | null> {
  return async () => {
    const cur = (await workers())[spec.name]
    if (!cur || cur.task !== spec.task) return null
    if (spec.phase !== 'gone' && cur.phase !== spec.phase) return null
    return text
  }
}

/**
 * What a queued wake-up's stale check needs, as plain data: it is stored with the section in
 * $.state.wake (sections are strings, so it travels as a prefix) and survives a hot reload.
 */
export type WakeSpec =
  | { kind: 'worker'; name: string; task: string | null; phase: string }
  | { kind: 'wave'; run: string; wave: number }
  | { kind: 'scouts' }
  | { kind: 'blocked-report'; name: string; run: string; task: string; dispatchedAt: number | null }
  | { kind: 'overtime'; name: string; task: string | null; due: number | null }

function guardOf(spec: WakeSpec, text: string): () => Promise<string | null> {
  switch (spec.kind) {
    case 'wave':
      return waveGuard(spec)
    case 'scouts':
      return scoutsGuard
    case 'blocked-report':
      return blockedReportGuard(spec, text)
    case 'overtime':
      return overtimeGuard(spec, text)
    case 'worker':
      return workerGuard(spec, text)
  }
}

const WAKE_MARK = '\u0001omh-guard:'
const WAKE_END = '\u0001'

export function encodeWake(text: string, spec: WakeSpec): string {
  return `${WAKE_MARK}${JSON.stringify(spec)}${WAKE_END}${text}`
}

export function decodeWake(raw: string): { text: string; spec: WakeSpec | null } {
  if (!raw.startsWith(WAKE_MARK)) return { text: raw, spec: null }
  const end = raw.indexOf(WAKE_END, WAKE_MARK.length)
  if (end < 0) return { text: raw, spec: null }
  try {
    const spec = JSON.parse(raw.slice(WAKE_MARK.length, end)) as WakeSpec
    return { text: raw.slice(end + 1), spec }
  } catch {
    return { text: raw.slice(end + 1), spec: null }
  }
}

/**
 * Gather wake-ups for a moment so several workers finishing together wake the lead once. The
 * sections wait in $.state, so a reload between queueing and sending loses nothing: session.start
 * calls flushWake() again. While the lead is in its own turn they wait there too: submitted now they
 * would sit in the host's queue past their check, and reach the lead minutes later as old news.
 */
export async function queueWake(section: string, guard?: () => Promise<string | null>, spec?: WakeSpec): Promise<void> {
  if (!rt.options.wakeOnSettle) return
  if (guard) rt.wakeGuards.set(section, guard)
  await host().state.wake.set(w => ({ ...w, sections: [...w.sections, spec ? encodeWake(section, spec) : section] }))
  armWake()
}

export function armWake(ms = 1500): void {
  if (rt.wakeTimer !== null) return
  rt.wakeTimer = host().clock.after(ms, () => {
    rt.wakeTimer = null
    void (async () => {
      const $ = host()
      const { sections } = await $.state.wake.get()
      if (sections.length === 0) return
      if ((await $.session?.busy?.().catch(() => false)) === true) return armWake(HELD_WAKE_MS)
      // Take what was read, not what was queued meanwhile.
      await $.state.wake.set(w => ({ ...w, sections: w.sections.slice(sections.length) }))
      // A section whose worker no longer holds its task is dropped; a settle table is rebuilt from the live state.
      const fresh: string[] = []
      const usedGuards = new Map<string, () => Promise<string | null>>()
      for (const raw of sections) {
        const { text: section, spec } = decodeWake(raw)
        // The closure is gone after a reload; the persisted spec rebuilds the same check.
        const guard =
          rt.wakeGuards.get(section) ??
          (spec === null ? undefined : guardOf(spec, section))
        rt.wakeGuards.delete(section)
        if (guard) usedGuards.set(section, guard)
        const text = guard ? await guard().catch(() => section) : section
        if (text !== null && !fresh.includes(text)) fresh.push(text) // two settles of one wave rebuild to one table
      }
      if (fresh.length === 0) return
      try {
        await $.prompt.submit({ text: fresh.join('\n\n---\n\n') })
      } catch (err) {
        // Do not lose the wake when the host is briefly unready (for example a lead whose session
        // is not restored yet). The next flush or settle retries the same sections and their guards.
        for (const [section, guard] of usedGuards) rt.wakeGuards.set(section, guard)
        await $.state.wake.set(w => ({ ...w, sections: [...w.sections, ...sections] }))
        throw err
      }
    })().catch(err => log(`wake failed: ${(err as Error).message}`))
  })
}

/** After a reload, or at the end of the lead's turn: send what was queued before it. */
export async function flushWake(): Promise<void> {
  if ((await host().state.wake.get()).sections.length === 0) return
  rt.wakeTimer?.cancel() // a held wake-up's retry is further out
  rt.wakeTimer = null
  armWake()
}

// ------------------------------------------------------------------ watchers

export function startWatcher(name: string, pane: string): void {
  const old = rt.watchers.get(name)
  if (old && old.pane === pane && !old.stopped) return
  if (old) old.stopped = true
  const ctl = { pane, stopped: false }
  rt.watchers.set(name, ctl)
  const $ = host()
  void (async () => {
    let backoff = 1000
    while (!ctl.stopped) {
      let ended = false
      let buf = ''
      try {
        const stream = $.process.spawn({ argv: watchArgv(rt.watchPy, pane, name) })
        for await (const chunk of stream) {
          if (ctl.stopped) break
          if (chunk.stream === 'stderr') {
            log(`watcher ${name}: ${chunk.text.trim()}`)
            continue
          }
          buf += chunk.text
          let i: number
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i)
            buf = buf.slice(i + 1)
            let msg: { status?: string; ts?: number; error?: string }
            try {
              msg = JSON.parse(line)
            } catch {
              continue
            }
            if (typeof msg.status === 'string') {
              backoff = 1000
              if (msg.status === 'gone') ended = true
              void feed(name, { kind: 'status', status: msg.status, at: msg.ts ?? (await $.clock.now()) })
            } else if (msg.error) {
              log(`watcher ${name}: ${msg.error}`)
            }
          }
        }
      } catch (err) {
        log(`watcher ${name} failed: ${(err as Error).message}`)
      }
      if (ended || ctl.stopped) break
      await new Promise<void>(resolve => $.clock.after(backoff, resolve))
      backoff = Math.min(backoff * 2, 30_000)
    }
    if (rt.watchers.get(name) === ctl) rt.watchers.delete(name)
  })()
}

// ------------------------------------------------------------------ subagent workers

async function listedStatus(agentId: string): Promise<string | undefined> {
  const sub = host().subagent
  if (!sub) return undefined
  const list = await sub.list().catch(() => null)
  return list?.find(a => a.id === agentId)?.status
}

async function subagentScreenOf(w: OmhWorker): Promise<string> {
  const id = subagentIdOf(w)
  return id === null ? '' : subagentScreen(rt.subagentEnds.get(id), await listedStatus(id))
}

/**
 * A subagent's run ended (turn.complete with its agentId). Its answer is the report: saved as
 * result.md unless it starts with BLOCKED or the subagent wrote the file itself.
 */
export async function onSubagentEnd(agentId: string, reason: string, answer: string): Promise<void> {
  const $ = host()
  // Kept even for a subagent not (yet) recorded: dispatch applies an end that beat it.
  rt.subagentEnds.set(agentId, { reason, answer })
  const w = Object.values(await workers()).find(x => subagentIdOf(x) === agentId)
  if (!w) return
  let status = endStatusOf(reason)
  if (w.run !== null && w.task !== null && ACTIVE.has(w.phase)) {
    const file = paths().result(w.run, w.task)
    const blocked = /^\s*BLOCKED\b/.test(answer)
    if (blocked) status = 'gone'
    else if (status === 'done' && answer.trim() !== '' && !(await hasText($, file))) await $.fs.write(file, `${answer.trim()}\n`)
  }
  await feed(w.name, { kind: 'status', status, at: await $.clock.now() })
}

/** Keep polling $.subagent?.list() while any subagent worker has a task out: it says when one waits or dies. */
export function armSubagentPoll(): void {
  if (rt.pollTimer !== null) return
  rt.pollTimer = host().clock.after(10_000, () => {
    rt.pollTimer = null
    void pollSubagents().catch(err => log(`subagent poll failed: ${(err as Error).message}`))
  })
}

async function pollSubagents(): Promise<void> {
  const $ = host()
  const out = Object.values(await workers()).filter(w => isSubagentWorker(w) && ACTIVE.has(w.phase))
  if (out.length === 0) return
  const sub = $.subagent
  if (!sub) return
  const list = await sub.list()
  const now = await $.clock.now()
  for (const w of out) {
    const id = subagentIdOf(w)!
    // Its end comes by turn.complete; until then only waiting, running and a death are news.
    if (rt.subagentEnds.has(id)) continue
    const status = settleStatusOf(list.find(a => a.id === id)?.status)
    if (status !== 'done') await feed(w.name, { kind: 'status', status, at: now })
  }
  armSubagentPoll()
}

/** Re-arm a stored due time after a reload (the in-memory timers are gone). */
async function armOvertime(w: OmhWorker): Promise<void> {
  const due = w.overtimeAt ?? null
  if (due === null || !ACTIVE.has(w.phase)) return
  const now = await host().clock.now()
  await perform(w, { type: 'overtime', ms: Math.max(0, due - now) })
}

export function stopWatcher(name: string): void {
  const w = rt.watchers.get(name)
  if (w) w.stopped = true
  rt.watchers.delete(name)
  for (const k of [`tick:${name}`, `stall:${name}`, `overtime:${name}`, `blocked:${name}`]) {
    rt.timers.get(k)?.cancel()
    rt.timers.delete(k)
  }
}

// ------------------------------------------------------------------ quota

export async function refreshQuota(only?: readonly Provider[], force = false): Promise<Record<string, OmhQuota>> {
  const $ = host()
  const cfg = rt.cfg
  const providers = only ?? providersOf(cfg)
  const cached = await $.state.quota.get()
  const now = await $.clock.now()
  const ttl = (cfg?.quota.cacheSeconds ?? 120) * 1000
  const fresh: Record<string, OmhQuota> = {}
  await Promise.all(
    providers.map(async p => {
      if (cfg?.quota.providers[p]?.enabled === false) return
      const q = cached[p]
      if (quotaFresh(q, now, ttl, force)) return
      fresh[p] = mergeProbe(q, await probe($, p, cfg?.quota.providers[p]?.command))
    }),
  )
  if (Object.keys(fresh).length === 0) return cached
  return $.state.quota.set(all => ({ ...all, ...fresh }))
}

// ------------------------------------------------------------------ history

export async function historyFile(): Promise<string> {
  const $ = host()
  const home = (await $.env.get('HOME')) ?? ''
  const state = (await $.env.get('XDG_STATE_HOME')) ?? `${home}/.local/state`
  return `${state}/oh-my-herdr/history.jsonl`
}

export async function recordHistory(run: string, task: string, closing: Closing, how: 'verified' | 'abandoned'): Promise<void> {
  const $ = host()
  const p = paths()
  const d = await readJson<DispatchFile>($, p.dispatch(run, task))
  const plan = await loadPlan(run)
  const title = plan?.waves.flatMap(w => w.tasks).find(t => t.id === task)?.title ?? task
  const line = {
    ts: new Date(closing.at).toISOString(),
    project: p.root,
    run,
    task,
    title,
    intent: d?.intent ?? null,
    category: d?.category ?? null,
    profile: d?.profile ?? null,
    model: d?.model ?? null,
    family: d?.family ?? null,
    override: d?.override ?? false,
    duration_s: d ? Math.round((closing.at - d.dispatchedAt) / 1000) : null,
    outcome: how === 'abandoned' ? `abandoned${d?.outcome ? ` (${d.outcome})` : ''}` : (d?.outcome ?? 'finished'),
    diagnose: d?.diagnose ?? null,
    retries: d?.retries ?? 0,
    quality: closing.quality,
  }
  await appendLine($, await historyFile(), JSON.stringify(line))
}

// ------------------------------------------------------------------ start

/** Bring workers on disk into $.state (keeping what survived a reload) and watch the live ones. */
export async function reconcile(): Promise<void> {
  const $ = host()
  const p = paths()
  // Only this session's workers: .omh/agents/ is shared, and another lead's must not be watched or alerted on.
  const files = (await listWorkers($, p)).filter(f => ownsWorker(f, p, leadId()))
  const known = await workers()
  const now = await $.clock.now()
  const subagent = $.subagent
  const listed = subagent && files.some(f => isSubagentPane(f.pane)) ? await subagent.list().catch(() => []) : []
  for (const f of files) {
    const sub = isSubagentPane(f.pane)
    // A subagent missing from the list ended before the reload: its end (and answer) is lost unless result.md was written.
    const status = sub ? settleStatusOf(listed.find(a => `agent:${a.id}` === f.pane)?.status) : await agentStatus($, f.pane).catch(() => 'unknown')
    let w = known[f.name]
    if (!w || w.pane !== f.pane) {
      w = newWorker({ name: f.name, pane: f.pane, profile: f.profile, family: f.family, agent: f.agent })
      if (f.run && f.task) {
        const d = await readJson<DispatchFile>($, p.dispatch(f.run, f.task))
        const done = await hasText($, p.result(f.run, f.task))
        const closed =
          (await $.fs.exists(p.verified(f.run, f.task))) || (await $.fs.exists(p.abandoned(f.run, f.task))) || (await $.fs.exists(p.collected(f.run, f.task)))
        if (!closed) {
          // Unknown history: if it was dispatched long enough ago, assume it started.
          const long = d !== null && now - d.dispatchedAt > stallMsOf(rt.cfg, f.agent)
          const dispatchedAt = d?.dispatchedAt ?? now
          // The limit comes from the category recorded at dispatch; without a stored due, count from the start.
          const overtimeMs = maxTaskMs(rt.cfg, d?.category ?? f.category)
          w = {
            ...w,
            task: f.task,
            run: f.run,
            dispatchedAt,
            sawWorking: long,
            phase: done ? 'finished' : status === 'working' ? 'running' : 'dispatched',
            overtimeMs,
            overtimeAt: overtimeMs > 0 && !done ? dispatchedAt + overtimeMs : null,
          }
        }
      }
    }
    await setWorker(w)
    if (status === 'gone') {
      await feed(f.name, { kind: 'status', status: 'gone', at: now })
    } else if (sub) {
      if (ACTIVE.has(w.phase)) {
        // Its turn.complete (and the answer with it) came before the reload: only result.md can tell.
        await feed(f.name, { kind: 'status', status: status === 'done' ? 'gone' : status, at: now })
        armSubagentPoll()
      }
    } else {
      startWatcher(f.name, f.pane)
      if (ACTIVE.has(w.phase)) await feed(f.name, { kind: 'tick', at: now })
    }
    // The timers live in memory only: rebuild the overtime one from the due time kept in the worker.
    const cur = (await workers())[f.name]
    if (cur && ACTIVE.has(cur.phase)) await armOvertime(cur)
    if (cur && cur.phase === 'blocked' && cur.blockedHold != null) {
      // With the check turned off meanwhile, the re-check alerts at once.
      armBlockedRecheck(cur, blockedCheckCfg() === null ? 0 : cur.blockedHold.nextAt - (await $.clock.now()))
    }
  }
  // Workers in $.state whose file is gone were torn down elsewhere.
  for (const name of Object.keys(known)) if (!files.some(f => f.name === name)) await dropWorker(name)
}
