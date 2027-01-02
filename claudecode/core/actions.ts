// GENERATED FILE - do not edit; source: /core/actions.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// What the tools and commands do: spawn, dispatch, plan, verify, gate, collect, teardown, check.
// Each returns { ok, text } for the model; errors are answers, not exceptions.


import type { OmhWorker } from './types'
import { BLOCKED_CHECK_URL } from './blocked-check'
import { type BackendSetting, claudeTrustProblem, configProblems, expandArgs, isSubagentProfile, maxTaskMs, statusReportProblems, type Config } from './config'
import { diagnose, excerpt } from './diagnose'
import { hasText, listWorkers, ownsWorker, readGates, readJson, remove, runTag, runWorkerName, writeAtomic, writeJson, type Closing, type DispatchFile, type WorkerFile } from './files'
import { agentStatus, closePane, paneExists, promptWorker, readCommand, readScreen, resolveBackend, type BackendKind } from './backend'
import { APP_TAB_PANES, hcCount, hcPane, hcRun, hcWaitReady, inPlacingOrder, PASS_ENV, placement } from './hc'
import { arrangeGrid } from './hc-grid'
import { createTab, herdr, HerdrError, paneHome, shellQuote, splitPane, tabPanes } from './herdr'
import { place, type TabSlot } from './layout'
import { applyDraftEdits, DONE, draftDigest, findTask, isApproved, isScout, parsePlan, planRunId, SCOUT_ID, SCOUT_INTENTS, SCOUT_RUN, TASK_ID, unknownCategory, type DraftEdit } from './plan'
import { code, table } from './md'
import { formatQuota, providerOf, quotaAllows } from './quota'
import { INTENTS, isUsualPair, pickProfile, type Intent } from './route'
import { ACTIVE, isFree, newWorker } from './settle'
import { isSubagentPane, isSubagentWorker, subagentPane, subagentReporting } from './subagent'
import {
  config,
  diagnoseWorker,
  armSubagentPoll,
  dropWorker,
  feed,
  host,
  historyFile,
  currentRun,
  leadId,
  openRun,
  liveWorkersAll,
  leadLive,
  loadPlan,
  logEvent,
  bindRun,
  isClosed,
  otherLiveLead,
  readLead,
  onSubagentEnd,
  paths,
  recheck,
  recordHistory,
  refreshQuota,
  refreshRun,
  runNotes,
  rt,
  setWorker,
  startWatcher,
  stopWatcher,
  unbindRun,
  workers,
} from './runtime'
import { handoffPrompt, statusBrief, statusText } from './text'
import { markLead, readUsage, recordUsage, usageLine, usageTable } from './usage'
import { ensureWorktree, existingWorktree, linkedWorktreeOf, mainCheckout, repoName, runSetup, sendLeadPrompt, startLead, trackedChanges, waitForLead } from './worktree'

export type Answer = { ok: boolean; text: string }

const ok = (text: string): Answer => ({ ok: true, text })
const fail = (text: string): Answer => ({ ok: false, text })

/** Names of the worker files this session owns (ownsWorker): .omh/agents/ is shared by every lead. */
async function ownedNames(opts: { usableHere?: boolean } = {}): Promise<Set<string>> {
  const $ = host()
  const p = paths()
  const here = (cwd: string | undefined) => (cwd ?? '').replace(/\/+$/, '') === p.root.replace(/\/+$/, '')
  return new Set((await listWorkers($, p)).filter(f => ownsWorker(f, p, leadId()) && (opts.usableHere !== true || here(f.cwd))).map(f => f.name))
}

/**
 * A scout's id as stored: the bare id when unbound; `<runtag>-<id>` when bound, so two leads' scouts
 * never share runs/_scout/<id>/. The worker's task is this key too (the runtime reads the result by it).
 * Accepts the bare id or the tagged one (what a wake-up lists); null when it is not a scout of this session.
 */
function scoutKey(p: ReturnType<typeof paths>, id: string): { base: string; key: string } | null {
  if (p.boundRun === null) return isScout(id) ? { base: id, key: id } : null
  const prefix = `${runTag(p.boundRun)}-`
  const base = id.startsWith(prefix) ? id.slice(prefix.length) : id
  return isScout(base) ? { base, key: `${prefix}${base}` } : null
}

/** Whether a task id names a scout (bare, or tagged by this bound session). */
const isScoutRef = (p: ReturnType<typeof paths>, id: string) => scoutKey(p, id) !== null

const NAME = /^[a-z][a-z0-9_-]{0,31}$/
const STARTUP_MS = 90_000

async function quota(_cfg: Config) {
  await refreshQuota()
  return host().state.quota.get()
}

// ------------------------------------------------------------------ spawn

export type SpawnArgs = {
  name: string
  category?: string
  profile?: string
  intent?: Intent | null
  avoidFamilies?: string[]
  cwd?: string
}

export type Spawned = { worker: OmhWorker; warnings: string[] }

/** Start a worker; on failure the answer explains why (diagnosis and screen included). */
export async function spawn(args: SpawnArgs): Promise<Spawned | Answer> {
  const $ = host()
  const p = paths()
  const cfg = await config()
  if (!NAME.test(args.name)) return fail(`invalid worker name '${args.name}' (must match ${NAME.source})`)

  const ws = await workers()
  // .omh/agents/<name>.json is shared by every lead: never overwrite another session's live worker.
  const onDisk = await readJson<WorkerFile>($, p.agent(args.name))
  if (onDisk && !ownsWorker(onDisk, p, leadId()) && (isSubagentPane(onDisk.pane) || (await paneExists($, onDisk.pane).catch(() => true)))) {
    return fail(`worker name '${args.name}' is taken by another lead's live worker (pane ${onDisk.pane}); choose another name`)
  }
  const existing = ws[args.name]
  if (existing && existing.phase !== 'gone') {
    const st = await agentStatus($, existing.pane).catch(() => 'unknown')
    if (st !== 'gone') return fail(`worker '${args.name}' already exists (pane ${existing.pane}, ${existing.phase}); reuse it or tear it down first`)
  }

  const q = await quota(cfg)
  let profile: string
  let warnings: string[] = []
  if (args.profile) {
    if (!cfg.profiles[args.profile]) return fail(`unknown profile '${args.profile}' (known: ${Object.keys(cfg.profiles).join(', ')})`)
    if (isSubagentProfile(cfg, args.profile)) return fail(`profile '${args.profile}' runs as a subagent, which starts with its task: omh_dispatch it instead`)
    const allowed = quotaAllows(cfg, q, args.profile)
    if (allowed !== true) return fail(JSON.stringify({ error: 'quota-exhausted', profile: args.profile, reason: allowed, hint: 'pick another profile, or leave profile out so routing skips exhausted providers' }))
    profile = args.profile
  } else if (args.category) {
    // A subagent starts with its task (omh_dispatch); a pane worker is all omh_spawn can start ahead of time.
    const quotaOk = (pr: string) => (isSubagentProfile(cfg, pr) ? 'a subagent profile (starts at dispatch)' : quotaAllows(cfg, q, pr))
    const r = pickProfile(cfg, args.category, { intent: args.intent ?? null, avoidFamilies: args.avoidFamilies ?? [], quotaOk, unusable: await unusableProfiles(cfg) })
    if (!r.ok) return fail(JSON.stringify({ error: 'no-profile', reason: r.error, skipped: r.skipped }))
    profile = r.profile
    warnings = r.warnings
  } else {
    return fail('give a category or a profile')
  }

  if (cfg.maxConcurrent > 0) {
    // Across every run: workers of other runs share the limit (their agent files are central).
    const live = (await liveWorkersAll()) - (ws[args.name] && ws[args.name]!.phase !== 'gone' ? 1 : 0)
    if (live >= cfg.maxConcurrent) return fail(`max_concurrent=${cfg.maxConcurrent} workers already running; reuse a free one or tear one down`)
  }

  const prof = cfg.profiles[profile]!
  const spec = cfg.agents[prof.agent]
  if (!spec) return fail(`profile '${profile}' uses unknown agent '${prof.agent}'`)
  if (spec.launch === 'subagent') return fail(`profile '${profile}' runs as a subagent, which starts with its task: omh_dispatch it instead`)
  const cwd = args.cwd ?? p.root
  // A pane worker whose agent has a preflight: fail before a pane is made, with the fix.
  if (spec.trust === 'claude-json') {
    const problem = await claudeTrustProblem($, cwd, spec.env ?? {})
    if (problem !== null) return fail(problem)
  }
  const kind = await backendOf(cfg)
  if ('error' in kind) return fail(kind.error)
  // Agent-level args go first, so every profile of the agent gets them; placeholders resolve here.
  const launchArgs = expandArgs([...(spec.args ?? []), ...prof.args], { cwd, root: p.root, omh_dir: p.omh.startsWith('/') ? p.omh : `${p.root}/${p.omh}` })

  let pane: string
  let started: Awaited<ReturnType<typeof startAgent>>
  if (kind.kind === 'hc') {
    const s = await startHcWorker(args.name, cfg, spec, launchArgs, cwd)
    if ('text' in s) return s
    ;({ pane, started } = s)
  } else {
    try {
      pane = await workerPane(cfg.maxPanesPerTab, cwd)
    } catch (err) {
      return fail(`could not get a pane: ${(err as Error).message}`)
    }
    started = await startAgent(args.name, pane, spec.launch, spec, launchArgs, cwd)
  }
  const file: WorkerFile = {
    name: args.name,
    category: args.category ?? null,
    profile,
    family: prof.family,
    agent: prof.agent,
    pane,
    cwd,
    // A bound lead's own workers belong to its run (ownsWorker); an unbound session's stay run-less.
    run: p.boundRun,
    task: null,
    task_dir: null,
    ...(leadId() !== null && { lead: leadId()! }),
  }
  await writeJson($, p.agent(args.name), file)
  const worker = { ...newWorker({ name: args.name, pane, profile, family: prof.family, agent: prof.agent }), run: p.boundRun, lastStatus: started.status }
  await setWorker(worker)
  startWatcher(args.name, pane)

  if (!started.ok) {
    const diag = diagnose({
      agent: prof.agent,
      phase: 'blocked',
      screen: started.screen,
      hasResult: false,
      quotaExhausted: null,
      neverReported: /\(no status\)/.test(started.reason),
      ...(spec.diagnose !== undefined && { rules: spec.diagnose }),
      at: await $.clock.now(),
    })
    await setWorker({ ...worker, diagnosis: diag })
    return fail(
      [
        `worker '${args.name}' (${profile}) did not become ready in ${pane}: ${started.reason}`,
        `Diagnosis: ${diag.verdict} — ${diag.evidence}`,
        `Hint: ${diag.hint}`,
        'Screen:',
        '```',
        excerpt(started.screen, 15),
        '```',
        `The pane is left open and recorded as '${args.name}'. Once it is fixed (ask the user), dispatch to it by name; or omh_teardown it.`,
      ].join('\n'),
    )
  }
  return { worker, warnings }
}

/** The backend setting in force: config.json's "backend" unless it is auto, else the plugin option. */
export const backendSettingOf = (cfg: Config): BackendSetting => (cfg.backend !== 'auto' ? cfg.backend : rt.options.backend)

/** Where new pane workers start, from the backend setting and where the lead runs. */
export async function backendOf(cfg: Config): Promise<{ kind: BackendKind } | { error: string }> {
  return resolveBackend(backendSettingOf(cfg), { inHerdr: (await host().env.get('HERDR_ENV')) === '1', inHc: rt.selfTerminal !== null })
}

/**
 * A worker in a new hc terminal: a child of the lead's terminal that outlives it, in an omh tab of
 * the lead's space when the lead is in the Herdr app (config hc.panes). The program gets the lead's
 * PATH and OMH_ROLE=worker, since the hc core runs programs in its own environment.
 */
async function startHcWorker(
  name: string,
  cfg: Config,
  spec: NonNullable<Config['agents'][string]>,
  args: string[],
  cwd: string,
): Promise<{ pane: string; started: Awaited<ReturnType<typeof startAgent>> } | Answer> {
  const $ = host()
  const env: Record<string, string> = {}
  for (const k of PASS_ENV) {
    const v = await $.env.get(k)
    if (v) env[k] = v
  }
  Object.assign(env, spec.env ?? {}, { OMH_ROLE: 'worker' })
  const argv = [...(spec.launch === 'command' ? (spec.command ?? [spec.bin]) : [spec.bin]), ...args]
  let address: string
  try {
    address = await inPlacingOrder(async () => {
      const labels = { 'omh.worker': name, ...(await placement($, { cfg: cfg.hc, root: paths().root, lead: rt.selfTerminal, maxPanes: cfg.maxPanesPerTab })) }
      const started = await hcRun($, { name, cwd, argv, env, labels, notify: cfg.hc.notify })
      const tab = (labels as Record<string, string>)['herdr.tab']
      // Before the next one is placed: two edits at once would only make each other start over.
      if (cfg.hc.grid && tab !== undefined && (await hcCount($, { 'herdr.tab': tab }).catch(() => 0)) > APP_TAB_PANES) await arrangeGrid($, tab, started)
      return started
    })
  } catch (err) {
    return fail(`could not start a herdr-core terminal for '${name}': ${(err as Error).message}`)
  }
  const pane = hcPane(address)
  const ready = await hcWaitReady($, pane, STARTUP_MS)
  if (ready.ok) return { pane, started: { ok: true, status: ready.status } }
  return { pane, started: { ok: false, status: ready.status, reason: ready.reason, screen: await readScreen($, pane, 40).catch(() => '') } }
}

/** `panes`: the tab's worker panes in the order they opened (the grid's positions), null where one closed. */
type TabRecord = { tab: string; root_pane: string; used?: boolean; panes?: (string | null)[] }

/**
 * A pane for a new worker: in an omh-workers tab of the lead's workspace with room (fewer than
 * `maxPanes` panes), else in a new tab there. `.omh/tab.json` keeps the tabs, oldest first.
 */
async function workerPane(maxPanes: number, cwd: string): Promise<string> {
  const $ = host()
  const p = paths()
  const raw = await readJson<TabRecord | { tabs: TabRecord[] }>($, p.tab)
  const records: TabRecord[] = raw === null ? [] : 'tabs' in raw ? raw.tabs : [raw] // the single-tab file of 0.2
  const slots: TabSlot[] = []
  const live: TabRecord[] = []
  for (const r of records) {
    const panes = await tabPanes($, r.tab)
    if (panes === null) continue
    // Keep the positions; a pane closed since leaves a hole the next worker fills.
    r.panes = (r.panes ?? [r.root_pane]).map(id => (id !== null && panes.includes(id) ? id : null))
    while (r.panes.length > 0 && r.panes[r.panes.length - 1] === null) r.panes.pop()
    live.push(r)
    const freeRoot = !r.used && panes.includes(r.root_pane) ? r.root_pane : null
    slots.push({ tab: r.tab, freeRoot, panes: r.panes })
  }
  const at = place(slots, maxPanes)
  let pane: string
  if (at.kind === 'root') {
    pane = at.pane
    for (const r of live) if (r.tab === at.tab) r.used = true
  } else if (at.kind === 'split') {
    pane = await splitPane($, at.anchor, at.direction, cwd, at.ratio)
    const r = live.find(x => x.tab === at.tab)!
    r.panes![at.index] = pane
  } else {
    const home = rt.selfPane === null ? null : await paneHome($, rt.selfPane)
    const t = await createTab($, at.label, cwd, home?.workspace ?? null)
    live.push({ tab: t.tab, root_pane: t.pane, used: true, panes: [t.pane] })
    pane = t.pane
  }
  await writeJson($, p.tab, { tabs: live })
  return pane
}

async function startAgent(
  name: string,
  pane: string,
  launch: 'herdr-kind' | 'command',
  spec: NonNullable<Config['agents'][string]>,
  args: string[],
  cwd: string,
): Promise<{ ok: true; status: string } | { ok: false; status: string; reason: string; screen: string }> {
  const $ = host()
  const failed = async (reason: string) => ({ ok: false as const, status: 'blocked', reason, screen: await readScreen($, pane, 40).catch(() => '') })
  if (launch === 'herdr-kind') {
    try {
      await herdr($, ['agent', 'start', name, '--kind', spec.kind ?? spec.name, '--pane', pane, '--timeout', String(STARTUP_MS), '--', ...args], STARTUP_MS + 15_000)
      return { ok: true, status: 'idle' }
    } catch (err) {
      return failed(err instanceof HerdrError && err.code ? `${err.code}: ${err.message}` : (err as Error).message)
    }
  }
  const env = { ...(spec.env ?? {}), ...(spec.detect_as ? { HERDR_AGENT: spec.detect_as } : {}), OMH_ROLE: 'worker' }
  const line = [
    `cd ${shellQuote(cwd)} && env`,
    ...Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`),
    ...[...(spec.command ?? [spec.bin]), ...args].map(shellQuote),
  ].join(' ')
  try {
    await herdr($, ['pane', 'run', pane, line])
  } catch (err) {
    return failed(`pane run failed: ${(err as Error).message}`)
  }
  // Wait in one host call (a hook's own sleeps count against its budget; a $ call does not).
  const wait = await $.process.run(
    [
      'sh',
      '-c',
      `i=0; while [ $i -lt ${STARTUP_MS / 1000} ]; do
         s=$(herdr agent get "$1" 2>/dev/null | python3 -c 'import json,sys; a=json.load(sys.stdin)["result"]["agent"]; print(a.get("agent_status") or a.get("status") or "")' 2>/dev/null)
         case "$s" in idle|done) echo "$s"; exit 0;; blocked) echo blocked; exit 3;; esac
         i=$((i+1)); sleep 1
       done; echo "timeout:$s"; exit 4`,
      'sh',
      pane,
    ],
    { timeoutMs: STARTUP_MS + 15_000 },
  )
  const status = wait.stdout.trim()
  if (wait.exitCode === 3) return failed('agent_not_ready: stopped at a prompt during startup (login? trust folder?)')
  if (wait.exitCode !== 0) return failed(`herdr never saw the agent become ready (${status || 'no status'})`)
  try {
    await herdr($, ['agent', 'rename', pane, name])
  } catch (err) {
    return failed(`could not name the agent: ${(err as Error).message}`)
  }
  return { ok: true, status }
}

// ------------------------------------------------------------------ dispatch

export type DispatchArgs = {
  task: string
  intent: string
  category?: string
  rationale: string
  brief: string
  worker?: string
  profile?: string
  reviews?: string
  cwd?: string
}

export async function dispatch(a: DispatchArgs): Promise<Answer> {
  const $ = host()
  const p = paths()
  const cfg = await config()

  if (!INTENTS.includes(a.intent as Intent)) return fail(`intent must be one of ${INTENTS.join(', ')} — decide it before dispatching (Intent Gate)`)
  const intent = a.intent as Intent
  if (!a.rationale?.trim()) return fail('rationale is required: one line on why this intent and category fit the task')
  if (!a.brief?.trim()) return fail('brief is required: what the worker must do, the files it owns, and how to check its work')

  // What is being sent: a task of the approved plan, or a scout (read-only, before or beside the plan).
  const sk = scoutKey(p, a.task)
  const scout = sk !== null
  let run: string
  let task: { id: string; title: string; category: string; owns: string[] }
  let workerBase: string
  if (scout) {
    if (!SCOUT_ID.test(sk.base)) return fail(`bad scout id '${a.task}' (must match ${SCOUT_ID.source})`)
    if (!SCOUT_INTENTS.includes(intent)) return fail(`a scout is read-only: its intent must be ${SCOUT_INTENTS.join(' or ')}; anything that changes files belongs in the approved plan`)
    run = SCOUT_RUN
    const fallback = intent === 'research' && cfg.categories.librarian ? 'librarian' : 'explore'
    task = { id: sk.key, title: sk.base, category: a.category ?? fallback, owns: [] }
    workerBase = runWorkerName(p.boundRun, sk.base)
    await remove($, p.collected(run, task.id))
  } else {
    const current = await currentRun()
    if (current === null) {
      return fail(`no plan yet, so '${a.task}' cannot be dispatched. To explore before planning, dispatch a scout instead (task id 'scout-<name>', intent explore or research), or use Explore subagents; then draft plan.md with omh_status action "draft".`)
    }
    run = current
    const plan = await loadPlan(run)
    const found = plan ? findTask(plan, a.task) : null
    if (!plan || !found) return fail(`task '${a.task}' is not in the plan of run ${run}; add it with omh_status action "plan" first (or, to look something up, dispatch a 'scout-<name>' task)`)
    const { wave } = found
    task = found.task

    // Gate: a later wave waits until every earlier gate has passed.
    const gates = await readGates($, p, run)
    const openGate = plan.waves.find(w => w.id < wave.id && !gates.has(w.id))
    if (openGate) {
      return fail(`wave ${wave.id} cannot start: the gate of wave ${openGate.id} (“${openGate.gate}”) has not been marked passed. Verify that wave and use omh_status action "gate".`)
    }
    if (await $.fs.exists(p.verified(run, task.id))) return fail(`task ${task.id} is already verified`)
    workerBase = runWorkerName(p.boundRun, `w${wave.id}-${task.id}`)
  }

  const category = a.category ?? task.category
  if (!cfg.categories[category]) return fail(unknownCategory(category, Object.keys(cfg.categories)))
  const warnings: string[] = []
  if (!scout && category !== task.category) warnings.push(`category ${category} differs from the plan's ${task.category}`)
  if (!isUsualPair(intent, category)) warnings.push(`intent ${intent} with category ${category} is unusual; rationale recorded`)

  // A task already out with a live worker is not sent twice.
  const ws = await workers()
  const holder = Object.values(ws).find(w => w.run === run && w.task === task.id && !isFree(w) && w.phase !== 'gone')
  if (holder && holder.name !== a.worker) return fail(`task ${task.id} is already with worker '${holder.name}' (${holder.phase}); wait for it or tear that worker down`)

  // Reviewers avoid the reviewed task's family.
  const avoid: string[] = []
  if (a.reviews) {
    const d = await readJson<DispatchFile>($, p.dispatch(run, a.reviews))
    if (d) avoid.push(d.family)
  }

  const q = await quota(cfg)
  let worker: OmhWorker | undefined
  let override = false
  if (a.worker) {
    worker = ws[a.worker]
    if (!worker) return fail(`no worker '${a.worker}'; leave worker out to have one started, or omh_spawn it`)
    if (isSubagentWorker(worker)) return fail(`worker '${a.worker}' is a subagent, which runs one task only; leave worker out (or pass its profile) to start a fresh one`)
    const st = await agentStatus($, worker.pane).catch(() => 'unknown')
    if (st === 'gone') return fail(`worker '${a.worker}' is gone; leave worker out to start a fresh one`)
    if (st === 'working' || st === 'blocked' || (!isFree(worker) && worker.task !== task.id)) {
      return fail(`worker '${a.worker}' is busy (${st}, task ${worker.task ?? 'none'})`)
    }
    const allowed = quotaAllows(cfg, q, worker.profile)
    if (allowed !== true) {
      return fail(JSON.stringify({ error: 'quota-exhausted', worker: worker.name, profile: worker.profile, reason: allowed, hint: 'dispatch again without "worker": routing skips exhausted providers' }))
    }
    override = true
  } else {
    let profile = a.profile
    if (profile) {
      override = true
      if (!cfg.profiles[profile]) return fail(`unknown profile '${profile}'`)
      const allowed = quotaAllows(cfg, q, profile)
      if (allowed !== true) return fail(JSON.stringify({ error: 'quota-exhausted', profile, reason: allowed, hint: 'leave profile out so routing picks one with quota' }))
    } else {
      const r = pickProfile(cfg, category, { intent, avoidFamilies: avoid, quotaOk: pr => quotaAllows(cfg, q, pr), unusable: await unusableProfiles(cfg) })
      if (!r.ok) return fail(JSON.stringify({ error: 'no-profile', reason: r.error, skipped: r.skipped }))
      profile = r.profile
      warnings.push(...r.warnings)
    }
    if (isSubagentProfile(cfg, profile)) {
      // A subagent is started below, once its brief is written; one per task, never reused.
      if (cfg.maxConcurrent > 0) {
        const finishedSubagents = Object.values(ws).filter(w => w.phase !== 'gone' && isSubagentWorker(w) && !ACTIVE.has(w.phase)).length
        const live = (await liveWorkersAll()) - finishedSubagents
        if (live >= cfg.maxConcurrent) return fail(`max_concurrent=${cfg.maxConcurrent} workers already running; wait for one or tear one down`)
      }
      const prof = cfg.profiles[profile]!
      worker = newWorker({ name: await freeName(workerBase), pane: subagentPane('starting'), profile, family: prof.family, agent: prof.agent })
    } else {
      // Reuse a free pane worker on that profile; otherwise start one named after the task.
      // Only this session's workers (ownsWorker) that run in this session's checkout (cwd = p.root): never another lead's pane,
      // nor a worker left in the main checkout after bindRun, nor one started in a subfolder. Ours (teardown, reconcile) is wider than usable here.
      const mine = await ownedNames({ usableHere: true })
      worker = Object.values(ws).find(w => w.profile === profile && isFree(w) && w.phase !== 'gone' && !isSubagentWorker(w) && mine.has(w.name))
      // hc keeps a finished turn's 'done' until the next report; herdr may show either.
      const free = worker ? await agentStatus($, worker.pane).catch(() => 'gone') : 'gone'
      if (free !== 'idle' && free !== 'done') worker = undefined
      if (!worker) {
        const name = await freeName(workerBase)
        const s = await spawn({ name, profile, intent, ...(a.cwd !== undefined && { cwd: a.cwd }) })
        if ('text' in s) return s
        worker = s.worker
        warnings.push(...s.warnings)
      }
    }
  }
  const sub = isSubagentWorker(worker)

  const prof = cfg.profiles[worker.profile]
  const dir = p.task(run, task.id)
  const result = p.result(run, task.id)
  const preamble = await preambleFor(cfg, category)
  const brief = [
    preamble,
    a.brief.trim(),
    '',
    `## Files you own`,
    scout
      ? '- None. This is a read-only scout: do not create, change or delete any file in the project. Your only write is the report below. Back every finding with file:line (or a URL for external docs).'
      : task.owns.length > 0
        ? task.owns.map(f => `- ${f}`).join('\n')
        : '- (none listed: change nothing outside what the task needs)',
    '',
    ...(sub
      ? subagentReporting(result)
      : [
          '## How to report back (required)',
          'When you are finished — or cannot continue — write your report to:',
          '',
          `    ${result}`,
          '',
          'Its first line is `STATUS: DONE`, or `STATUS: BLOCKED <one-sentence reason>` when you could not do the task.',
          'Include: summary of what you did or found, files changed (if any), how you verified it (commands and their outcome), and open questions or risks.',
          'Then reply in the chat with exactly one line and nothing else:',
          `DONE ${result}`,
          'or',
          'BLOCKED <one-sentence reason>',
          '',
        ]),
  ]
    .filter(x => x !== null)
    .join('\n')

  const prev = await readJson<DispatchFile>($, p.dispatch(run, task.id))
  await remove($, result)
  await remove($, p.abandoned(run, task.id))
  await $.fs.write(p.brief(run, task.id), brief)
  const now = await $.clock.now()
  // The limit is fixed now: a later config change must not move a task already in flight.
  const overtimeMs = maxTaskMs(cfg, category)
  const record: DispatchFile = {
    task: task.id,
    worker: worker.name,
    profile: worker.profile,
    family: worker.family,
    model: prof ? (sub ? `${prof.subagentType ?? 'general-purpose'} ${prof.model ?? 'inherit'}` : prof.args.join(' ')) : '',
    intent,
    category,
    rationale: a.rationale.trim(),
    override,
    warnings,
    dispatchedAt: now,
    retries: prev ? prev.retries + 1 : 0,
    outcome: null,
    diagnose: null,
  }
  await writeJson($, p.dispatch(run, task.id), record)
  const instruction = handoffPrompt({ brief: p.brief(run, task.id), result, owns: scout ? [] : task.owns, scout, subagent: sub })

  if (sub) {
    const started = await startSubagent(worker, prof, instruction, `omh ${task.id}`, a.cwd ?? p.root, { run, task: task.id, dir, category, at: now, overtimeMs })
    if ('text' in started) {
      if (prev) await writeJson($, p.dispatch(run, task.id), prev)
      else await remove($, p.dispatch(run, task.id))
      return started
    }
    worker = started
  } else {
    const wf = await readJson<WorkerFile>($, p.agent(worker.name))
    if (wf) await writeJson($, p.agent(worker.name), { ...wf, run, task: task.id, task_dir: dir, category, ...(leadId() !== null && { lead: leadId()! }) })
    // Recorded before the prompt: the agent can report `working` while the prompt call is still
    // returning, and the watcher never repeats it. A `working` fed to an idle worker is dropped.
    const idle = (await workers())[worker.name] ?? worker
    await feed(worker.name, { kind: 'dispatch', at: now, task: task.id, run, overtimeMs })
    try {
      await promptWorker($, worker, instruction)
    } catch (err) {
      rt.timers.get(`tick:${worker.name}`)?.cancel()
      rt.timers.delete(`tick:${worker.name}`)
      await setWorker(idle)
      if (wf) await writeJson($, p.agent(worker.name), wf)
      if (prev) await writeJson($, p.dispatch(run, task.id), prev)
      else await remove($, p.dispatch(run, task.id))
      await refreshRun()
      return fail(`prompt failed for '${worker.name}': ${(err as Error).message}${err instanceof HerdrError && err.code === 'agent_blocked' ? ` — it is waiting on a dialog; read it with \`${readCommand(worker)}\` and ask the user` : ''}`)
    }
  }
  if (scout) await markLead('scout', null, { task: task.id, at: now })
  await refreshRun()
  return ok(
    [
      `dispatched ${scout ? 'scout ' : ''}${task.id}${scout ? '' : ` (${task.title})`} → ${worker.name} [${worker.profile}, ${worker.family}${sub ? ', subagent' : ''}]`,
      `brief: ${p.brief(run, task.id)}`,
      ...warnings.map(w => `note: ${w}`),
      scout
        ? 'Do not wait or poll. Send the other scouts (and any Explore subagents) now, then end your turn: you will be woken when every scout is back.'
        : 'Do not wait or poll. Keep working on something else or end your turn: you will be woken when the wave settles or a worker needs you.',
    ].join('\n'),
  )
}

/** Start the subagent for a task, record it as a worker and feed the state machine; the worker, or why it did not start. */
async function startSubagent(
  w: OmhWorker,
  prof: Config['profiles'][string] | undefined,
  prompt: string,
  description: string,
  cwd: string,
  t: { run: string; task: string; dir: string; category: string; at: number; overtimeMs: number },
): Promise<OmhWorker | Answer> {
  const $ = host()
  const p = paths()
  const subagent = $.subagent
  if (!subagent) return fail(`the subagent for ${t.task} did not start: subagents are not available on this host; use a profile that runs in a pane`)
  const r = await subagent
    .spawn({ prompt, description, subagentType: prof?.subagentType ?? 'general-purpose', ...(prof?.model !== undefined && { model: prof.model }), cwd })
    .catch(err => ({ deny: (err as Error).message, agentId: undefined as string | undefined }) as const)
  if (r.deny !== undefined || !r.agentId) return fail(`the subagent for ${t.task} did not start: ${r.deny ?? 'no agent id came back'}`)
  const worker: OmhWorker = { ...w, pane: subagentPane(r.agentId) }
  const file: WorkerFile = { name: w.name, category: t.category, profile: w.profile, family: w.family, agent: w.agent, pane: worker.pane, cwd, run: t.run, task: t.task, task_dir: t.dir, ...(leadId() !== null && { lead: leadId()! }) }
  await writeJson($, p.agent(w.name), file)
  await setWorker(worker)
  await feed(w.name, { kind: 'dispatch', at: t.at, task: t.task, run: t.run, overtimeMs: t.overtimeMs })
  // Spawned means started: it is working from here on.
  await feed(w.name, { kind: 'status', status: 'working', at: await $.clock.now() })
  armSubagentPoll()
  // An end heard before the worker was recorded (a very quick subagent) is applied now.
  const early = rt.subagentEnds.get(r.agentId)
  if (early) await onSubagentEnd(r.agentId, early.reason, early.answer)
  return (await workers())[w.name] ?? worker
}

/**
 * A worker whose task is closed goes back to the free pool: in $.state (idle, no task or run) and in its
 * agent file (run, task and task_dir match), so ownership and reuse never see a stale run.
 */
async function freeWorker(holder: OmhWorker): Promise<void> {
  const $ = host()
  const p = paths()
  rt.timers.get(`overtime:${holder.name}`)?.cancel()
  rt.timers.delete(`overtime:${holder.name}`)
  await setWorker({ ...holder, phase: holder.phase === 'gone' ? 'gone' : 'idle', task: null, run: null, diagnosis: null, overtimeAt: null, overtimeMs: 0 })
  const wf = await readJson<WorkerFile>($, p.agent(holder.name))
  if (wf) await writeJson($, p.agent(holder.name), { ...wf, run: p.boundRun, task: null, task_dir: null })
}

async function freeName(base: string): Promise<string> {
  const ws = await workers()
  const taken = new Set((await listWorkers(host(), paths())).map(f => f.name))
  let stem = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '')
  if (!stem) stem = 'w'
  stem = stem.slice(0, 28)
  const used = (n: string) => ws[n] !== undefined || taken.has(n)
  if (!used(stem)) return stem
  for (let i = 2; ; i++) if (!used(`${stem}-${i}`)) return `${stem}-${i}`
}

async function preambleFor(cfg: Config, category: string): Promise<string | null> {
  const $ = host()
  const custom = cfg.categories[category]?.preamble
  let file = `${$.plugin.root}/skills/oh-my-herdr/assets/preambles/${category}.md`
  if (custom) {
    const home = (await $.env.get('HOME')) ?? ''
    file = custom.startsWith('~') ? home + custom.slice(1) : custom.startsWith('/') ? custom : `${cfg.dir}/${custom}`
  }
  try {
    return `${(await $.fs.read(file)).trim()}\n`
  } catch {
    return null
  }
}

// ------------------------------------------------------------------ status operations

async function readText($: ReturnType<typeof host>, path: string): Promise<string | null> {
  try {
    return await $.fs.read(path)
  } catch {
    return null
  }
}

/**
 * Step one of planning: the plan in prose, for the user to read and approve before any wave exists.
 * With `name` it starts a run (.omh/runs/<date>-<name>/draft.md) and makes it current; without, it
 * revises this session's run (the bound one, else current-run). A new run is never the default, so new
 * work cannot land in an old run. Earlier runs' drafts are left alone: each stays approvable by id.
 * With `edits` instead of `markdown`, it revises the run's draft.md (else its plan.md) in place:
 * each old_text must occur exactly once, and nothing is written unless every edit applies.
 */
export async function draftPlan(markdown: string, name?: string, edits?: DraftEdit[] | string): Promise<Answer> {
  const $ = host()
  const p = paths()
  if (edits !== undefined) {
    if (typeof edits === 'string') return fail(edits)
    if (markdown.trim()) return fail('give either "markdown" (the whole plan) or "edits", not both')
    if (name !== undefined) return fail('"edits" revise the current run\'s draft; a new run (with "name") needs the whole plan in "markdown"')
    const run = await openRun()
    if (run === null) return fail('no draft to edit yet: the first draft needs "markdown" and "name"')
    const base = (await readText($, p.draft(run))) ?? (await readText($, p.planMd(run)))
    if (base === null || base.trim() === '') return fail(`run ${run} has no draft.md or plan.md to edit; send the whole plan in "markdown"`)
    const applied = applyDraftEdits(base, edits)
    if ('error' in applied) return fail(`${applied.error} (${p.draft(run)} is unchanged)`)
    markdown = applied.text
  }
  if (!markdown.trim()) return fail('draft needs "markdown": the plan as markdown (goal, findings, approach, tasks with acceptance checks, risks, open questions)')
  const current = await openRun()
  let run: string
  if (name !== undefined) {
    const id = planRunId(name, new Date(await $.clock.now()))
    if (id === null) return fail(`bad name '${name}': give a short slug for the work, like "model-groups"`)
    if (id !== current) {
      if (await $.fs.exists(p.run(id))) {
        return fail(`run ${id} already exists. Pick another name for new work, or leave "name" out to revise the current run${current !== null ? ` (${current})` : ''}.`)
      }
      // A bound session keeps its run, so another draft takes nothing from it; an unbound one switches current-run.
      if (current !== null && p.boundRun === null) {
        const busy = Object.values(await workers()).filter(w => w.run === current && ACTIVE.has(w.phase))
        if (busy.length > 0) {
          return fail(
            `run ${current} still has work out (${busy.map(w => `${w.name}: ${w.task} ${w.phase}`).join(', ')}). Wait for it and close those tasks, or omh_teardown the workers, before starting run ${id}; to change this run's plan instead, leave "name" out.`,
          )
        }
      }
    }
    run = id
  } else {
    if (current === null) return fail('the first draft of a piece of work needs "name": a short slug for it (the run becomes .omh/runs/<date>-<name>/)')
    run = current
  }
  await writeAtomic($, p.draft(run), `${markdown.trim()}\n`)
  // A bound session keeps following its own run and leaves current-run alone; only an unbound one points it at the draft.
  const another = p.boundRun !== null && run !== p.boundRun
  if (p.boundRun === null) await writeAtomic($, p.currentRun, `${run}\n`)
  await refreshRun()
  const lines = markdown.trim().split('\n').length
  await logEvent('draft', run, { lines, digest: draftDigest(markdown) })
  await markLead('draft', run)
  if (another) {
    return ok(
      `draft written for run ${run}: ${p.draft(run)} (${lines} lines). It is not approved yet. This session stays bound to ${p.boundRun}. Tell the user: \`/omh approve ${run}\` opens a worktree and a new lead for it (keeping this session on ${p.boundRun}). Then END YOUR TURN.`,
    )
  }
  return ok(
    [
      `draft written for run ${run}: ${p.draft(run)} (${lines} lines). It is not approved yet.`,
      'Now give the user a short summary (goal, the tasks, anything you need them to decide) and the path, tell them `/omh plan` previews it in a pane beside you, then END YOUR TURN.',
      'Do not write plan.json or dispatch anything: the user reads or edits the draft and approves it with /omh approve, which makes it the run\'s plan.md and wakes you to derive the waves. If they ask for changes, draft again (leave "name" out).',
    ].join('\n'),
  )
}

/**
 * /omh approve: the current run's draft.md, as it is now, becomes its plan.md (an earlier plan.md is
 * kept as plan.v<n>.md). With no draft, it approves plan.md again, as after editing it by hand.
 */
export async function approvePlan(runId?: string): Promise<Answer & { file?: string; run?: string }> {
  const $ = host()
  const p = paths()
  let run: string | null
  if (runId !== undefined && runId.trim() !== '') {
    run = await findRun($, p, runId.trim())
    if (run === null) {
      const drafts = await runIds($, p)
      const waiting: string[] = []
      for (const id of drafts) if (await hasText($, p.draft(id))) waiting.push(id)
      return fail(`no run '${runId}'. Runs with a draft: ${waiting.length > 0 ? waiting.join(', ') : 'none'}`)
    }
  } else {
    run = await openRun()
  }
  if (run === null) return fail('no plan to approve; ask the lead to draft one first')
  const draft = await readText($, p.draft(run))
  const current = await readText($, p.planMd(run))
  let text: string
  if (draft !== null && draft.trim() !== '') {
    if (current !== null && current.trim() !== '' && current.trim() !== draft.trim()) {
      let n = 1
      while (await $.fs.exists(p.planVersion(run, n))) n++
      await writeAtomic($, p.planVersion(run, n), current)
    }
    await writeAtomic($, p.planMd(run), draft)
    await remove($, p.draft(run))
    text = draft
  } else if (current !== null && current.trim() !== '') {
    text = current
  } else {
    return fail(`run ${run} has no draft to approve (${p.draft(run)}); ask the lead to draft one first`)
  }
  await writeAtomic($, p.approval(run), `${draftDigest(text)}\n`)
  await refreshRun()
  const title = text.trim().split('\n').find(l => l.trim() !== '')?.replace(/^#+\s*/, '') ?? 'plan'
  return { ...ok(`approved plan.md of run ${run}: ${title}`), file: p.planMd(run), run }
}

/** Ids of the runs under .omh/runs, the scout run left out. */
export async function runIds($: ReturnType<typeof host>, p: ReturnType<typeof paths>): Promise<string[]> {
  let entries: { name: string; kind: string }[] = []
  try {
    entries = await $.fs.list(p.runs)
  } catch {
    // no runs yet
  }
  return entries.filter(e => e.kind === 'dir' && e.name !== SCOUT_RUN).map(e => e.name).sort()
}

/** A run named in full, or by a suffix that names only one (`b` for `20261121-b`); null if none or ambiguous. */
export async function findRun($: ReturnType<typeof host>, p: ReturnType<typeof paths>, id: string): Promise<string | null> {
  const ids = await runIds($, p)
  if (ids.includes(id)) return id
  const hits = ids.filter(r => r.endsWith(`-${id}`))
  return hits.length === 1 ? hits[0]! : null
}

/** /omh runs: every run under .omh/runs with its state, goal, progress and whose it is. */
export async function listRuns(): Promise<Answer> {
  const $ = host()
  const p = paths()
  const mine = await openRun()
  const rows: string[][] = []
  for (const id of await runIds($, p)) {
    const plan = await readJson<{ goal?: unknown; waves?: { id: number }[] }>($, p.plan(id))
    const waves = plan !== null && Array.isArray(plan.waves) ? plan.waves : []
    const gates = await readGates($, p, id)
    const passed = waves.filter(w => gates.has(w.id)).length
    let state: string
    if (await $.fs.exists(`${p.run(id)}/closed.json`)) state = 'closed'
    else if (waves.length > 0 && passed >= waves.length) state = 'finished'
    else if (await hasText($, p.draft(id))) state = 'draft'
    else if (waves.length > 0) state = 'running'
    else state = 'approved'
    const text = (await readText($, p.draft(id))) ?? (await readText($, p.planMd(id))) ?? ''
    const heading = text.trim().split('\n').find(l => l.trim() !== '')?.replace(/^#+\s*/, '').trim()
    const goal = heading || (typeof plan?.goal === 'string' && plan.goal.trim() !== '' ? plan.goal : id)
    const whose = [id === mine ? 'this session' : '', id === p.boundRun ? 'bound' : ''].filter(Boolean).join(', ')
    const lead = state === 'closed' ? null : await readLead(id)
    rows.push([code(id), state, lead?.pane ?? '–', lead?.root !== undefined ? code(lead.root) : '–', goal, waves.length > 0 ? `${passed}/${waves.length}` : '–', whose])
  }
  if (rows.length === 0) return ok('no runs yet; ask the lead to draft a plan (omh_status action "draft" with a "name")')
  return ok(`${table(['run', 'state', 'lead', 'root', 'goal', 'gates', 'mine'], rows)}\n\n\`/omh approve <run>\` opens a worktree and a new lead for the run; add \`here\` to bind this session instead.`)
}

/** The plan to show: the current run's draft, else its plan.md; null when none has text. */
export async function planFile(): Promise<string | null> {
  const $ = host()
  const p = paths()
  const run = await openRun()
  if (run !== null) {
    if (await hasText($, p.draft(run))) return p.draft(run)
    if (await hasText($, p.planMd(run))) return p.planMd(run)
  }
  return null
}

export async function writePlan(raw: unknown): Promise<Answer> {
  const $ = host()
  const p = paths()
  // Waves come from the current run's approved plan.md, never straight from exploring.
  const run = await openRun()
  if (run === null) {
    return fail('no plan yet. First write the plan in prose with omh_status action "draft" (markdown, and a "name" for the work), show the user a summary, and end your turn until they approve it with /omh approve.')
  }
  if (await hasText($, p.draft(run))) {
    return fail(`run ${run} has a draft waiting for approval (${p.draft(run)}). Ask the user to read it and run /omh approve, then end your turn. Do not dispatch anything until then.`)
  }
  const md = await readText($, p.planMd(run))
  if (md === null || md.trim() === '') {
    return fail(`run ${run} has no plan.md yet. Draft it with omh_status action "draft", and end your turn until the user approves it.`)
  }
  if (!isApproved(md, await readText($, p.approval(run)))) {
    return fail(`${p.planMd(run)} changed after it was approved. Ask the user to read it and run /omh approve, then end your turn. Do not dispatch anything until then.`)
  }
  const cfg = await config()
  const parsed = parsePlan(raw, Object.keys(cfg.categories))
  if ('errors' in parsed) return fail(`plan rejected (the approval still stands: fix these and call again):\n- ${parsed.errors.join('\n- ')}`)
  // Replanning keeps tasks already out: they must stay in the plan.
  const old = await loadPlan(run)
  for (const w of old?.waves ?? []) {
    for (const t of w.tasks) {
      if ((await $.fs.exists(p.dispatch(run, t.id))) && !findTask(parsed.plan, t.id)) {
        return fail(`task ${t.id} was already dispatched in run ${run}; keep it in the plan (for different work, draft a new run with a "name")`)
      }
    }
  }
  await writeJson($, p.plan(run), parsed.plan)
  const view = await refreshRun()
  return ok(`plan saved for run ${run} (${parsed.plan.waves.length} wave(s), ${parsed.plan.waves.reduce((n, w) => n + w.tasks.length, 0)} task(s)). Current wave: ${view?.current ?? 'none'}. Dispatch its tasks with omh_dispatch.`)
}

export async function closeTask(taskId: string, quality: string, how: 'verified' | 'abandoned'): Promise<Answer> {
  const $ = host()
  const p = paths()
  if (!quality?.trim()) return fail('quality is required: one line on how good the result was (what held up, what you had to fix)')
  if (isScoutRef(p, taskId)) {
    if (how === 'verified') return fail(`${taskId} is a scout: omh_collect closes it (there is nothing to verify); use action "abandon" for one without a usable report`)
    return (await closeScout(taskId, quality.trim())) ?? ok(`scout ${taskId} abandoned`)
  }
  const run = await currentRun()
  if (run === null) return fail('no run in progress')
  const plan = await loadPlan(run)
  if (!plan || !findTask(plan, taskId)) return fail(`task '${taskId}' is not in the plan of run ${run}`)
  if (how === 'verified' && !(await hasText($, p.result(run, taskId)))) {
    // Allowed (the lead may have done it) but said.
  }
  const holder = Object.values(await workers()).find(w => w.run === run && w.task === taskId)
  if (holder && (holder.phase === 'running' || holder.phase === 'dispatched' || holder.phase === 'checking')) {
    return fail(`task ${taskId} is still with worker '${holder.name}' (${holder.phase}); wait until it settles`)
  }
  const closing: Closing = { at: await $.clock.now(), quality: quality.trim() }
  await writeJson($, how === 'verified' ? p.verified(run, taskId) : p.abandoned(run, taskId), closing)
  await recordHistory(run, taskId, closing, how)
  if (holder) await freeWorker(holder)
  const view = await refreshRun()
  const wave = view?.waves.find(w => w.tasks.some(t => t.id === taskId))
  const open = wave?.tasks.filter(t => !DONE.has(t.status)).map(t => t.id) ?? []
  return ok(`${taskId} marked ${how}. ${open.length > 0 ? `Wave ${wave?.id} still open: ${open.join(', ')}.` : `Every task in wave ${wave?.id} is closed: run its gate (“${wave?.gate}”) and mark it with omh_status action "gate".`}`)
}

type TaskHolder = { run: string; taskId: string; holder: OmhWorker }

/** The worker a task is with now: dispatch.json's current worker, else the last one that held it. */
async function taskHolder(taskId: string): Promise<TaskHolder | Answer> {
  const $ = host()
  const sk = scoutKey(paths(), taskId)
  if (sk !== null) taskId = sk.key
  const run = sk !== null ? SCOUT_RUN : await currentRun()
  if (run === null) return fail('no run in progress')
  // The worker the task's dispatch.json names now; an old worker that once held it (before a re-dispatch) is not it.
  const ws = await workers()
  const d = await readJson<DispatchFile>($, paths().dispatch(run, taskId))
  const named = d?.worker !== undefined ? ws[d.worker] : undefined
  const holder =
    named && named.task === taskId && named.run === run
      ? named
      : Object.values(ws)
          .filter(w => w.run === run && w.task === taskId && w.phase !== 'gone')
          .at(-1)
  if (!holder) return fail(`no worker holds task ${taskId}`)
  return { run, taskId, holder }
}

/** Re-read the live status of the worker holding a task and correct its phase: for an alert the lead thinks is wrong. */
export async function recheckTask(taskId: string): Promise<Answer> {
  const found = await taskHolder(taskId)
  if (!('holder' in found)) return found
  const { taskId: id, holder } = found
  const r = await recheck(holder.name)
  if (!r) return fail(`worker '${holder.name}' is no longer recorded`)
  await refreshRun()
  const { before, after, live } = r
  const changed = before.phase !== after.phase
  return ok(
    `${id} → ${holder.name}: live status ${live}; phase ${changed ? `${before.phase} → ${after.phase}` : `stays ${after.phase}`}.` +
      (changed && after.phase === 'running' ? ' The alert was a missed transition: the worker is running again; you will be woken when the wave settles.' : '') +
      (!changed && (after.phase === 'stalled' || after.phase === 'idle-no-result') ? ` Read its screen with \`${readCommand(holder)}\` before re-dispatching or abandoning.` : '') +
      (!changed && after.diagnosis?.verdict === 'overtime' ? ' If it is fine and should keep going, call omh_status action "extend" with its task.' : ''),
  )
}

/** Push the next overtime check out: the lead saw the worker running and is fine with it. */
export async function extendTask(taskId: string, minutes?: number): Promise<Answer> {
  const $ = host()
  const found = await taskHolder(taskId)
  if (!('holder' in found)) return found
  const { holder } = found
  if (holder.phase !== 'dispatched' && holder.phase !== 'running') {
    return fail(`task ${found.taskId} is not out with a running worker (${holder.name} is ${holder.phase}); extend applies only while a task is running`)
  }
  if (holder.run !== null && holder.task !== null && (await hasText($, paths().result(holder.run, holder.task)))) {
    return fail(`task ${found.taskId} already has a result.md, so it is not running any more. Call omh_status action "recheck" to settle it.`)
  }
  if (minutes !== undefined && !(Number.isFinite(minutes) && minutes > 0)) return fail('minutes must be a positive number')
  const ms = minutes !== undefined ? Math.round(minutes * 60_000) : holder.overtimeMs
  if (!(ms > 0)) {
    return fail(
      `task ${found.taskId} has no time limit (max_task_minutes is 0 for its category) and no "minutes" was given, so there is nothing to extend. Set max_task_minutes in the config, or call extend with minutes.`,
    )
  }
  const now = await $.clock.now()
  await feed(holder.name, { kind: 'extend', at: now, ms })
  // Read the reply from the state the transition wrote, not the stale holder.
  const after = (await workers())[holder.name] ?? holder
  await refreshRun()
  // The transition refuses an extension when the task settled meanwhile (result landed, phase moved).
  if (after.overtimeAt !== now + ms) {
    return fail(`task ${found.taskId} changed while extending (${holder.name} is ${after.phase}); call omh_status action "recheck" to see where it stands`)
  }
  const elapsed = after.dispatchedAt !== null ? Math.max(0, now - after.dispatchedAt) : 0
  const due = new Date(after.overtimeAt ?? now + ms)
  return ok(
    `extended ${found.taskId} (${holder.name}): next check at ${due.toISOString()} (${Math.round(ms / 60_000)} min from now). It has been out ${Math.round(elapsed / 60_000)} min so far.`,
  )
}

export async function passGate(waveId: number, note: string | undefined): Promise<Answer> {
  const $ = host()
  const p = paths()
  const run = await currentRun()
  if (run === null) return fail('no run in progress')
  const view = await refreshRun()
  const wave = view?.waves.find(w => w.id === waveId)
  if (!view || !wave) return fail(`no wave ${waveId} in run ${run}`)
  const open = wave.tasks.filter(t => !DONE.has(t.status))
  if (open.length > 0) return fail(`wave ${waveId} has tasks not verified or abandoned: ${open.map(t => `${t.id} (${t.status})`).join(', ')}`)
  const gates = await readGates($, p, run)
  gates.add(waveId)
  await writeJson($, p.gates(run), { passed: [...gates].sort((x, y) => x - y), ...(note ? { notes: { [waveId]: note } } : {}) })
  await markLead('gate', run, { wave: waveId })
  const after = await refreshRun()
  const next = after?.current == null ? `gate ${waveId} passed. Every wave is done: run the final acceptance check, report, and omh_teardown.` : `gate ${waveId} passed. Wave ${after.current} may start now.`
  const usage = await recordUsage(run)
  return ok(usage === null ? next : `${next}\n${usageLine(usage, `wave ${waveId}`)}`)
}

/** The lead reads the full table; /omh status shows a person the brief one unless asked for full. */
export async function status(form: 'full' | 'brief' = 'full'): Promise<Answer> {
  const view = await refreshRun()
  const text = (form === 'brief' ? statusBrief : statusText)(view, await workers(), await runNotes())
  const usage = view === null ? null : await readUsage(view.id)
  return ok(usage === null ? text : `${text}\n\n${form === 'brief' ? usageLine(usage) : usageTable(usage)}`)
}

/** Close a scout: mark it collected (or abandoned, with a quality note) and close its worker's pane. */
async function closeScout(given: string, quality: string | null): Promise<Answer | null> {
  const $ = host()
  const p = paths()
  const taskId = scoutKey(p, given)?.key ?? given
  if (!(await $.fs.exists(p.dispatch(SCOUT_RUN, taskId)))) return fail(`no scout '${taskId}' was dispatched`)
  const holder = Object.values(await workers()).find(w => w.run === SCOUT_RUN && w.task === taskId)
  if (holder && (holder.phase === 'running' || holder.phase === 'dispatched' || holder.phase === 'checking')) {
    return fail(`scout ${taskId} is still with worker '${holder.name}' (${holder.phase}); wait until it settles`)
  }
  const closing: Closing = { at: await $.clock.now(), quality: quality ?? 'collected' }
  await writeJson($, p.collected(SCOUT_RUN, taskId), closing)
  if (quality !== null) await recordHistory(SCOUT_RUN, taskId, closing, 'abandoned')
  // A scout's worker has nothing more to do: close its pane rather than leave it idle.
  if (holder) await teardown([holder.name])
  return quality === null ? null : ok(`scout ${taskId} abandoned; its worker's pane is closed.`)
}

export async function collect(taskId: string): Promise<Answer> {
  const $ = host()
  const p = paths()
  const sk = scoutKey(p, taskId)
  if (sk !== null) {
    if (!SCOUT_ID.test(sk.base)) return fail(`bad scout id '${taskId}'`)
    taskId = sk.key
    const file = p.result(SCOUT_RUN, taskId)
    if (!(await hasText($, file))) return fail(`no report from scout '${taskId}' yet (${file})`)
    const text = (await $.fs.read(file)).trim()
    const closed = await closeScout(taskId, null)
    if (closed !== null) return closed
    return ok(
      [
        `===== scout ${taskId} (${file}) =====`,
        text,
        '=====',
        'Scout closed and its worker\'s pane closed. Its findings are claims: spot-check the file:line evidence you build the plan on.',
      ].join('\n'),
    )
  }
  const run = await currentRun()
  if (run === null) return fail('no run in progress')
  if (!TASK_ID.test(taskId)) return fail(`bad task id '${taskId}'`)
  const file = p.result(run, taskId)
  if (!(await hasText($, file))) return fail(`no result for task '${taskId}' yet (${file})`)
  return ok(
    [
      `===== ${taskId} (${file}) =====`,
      (await $.fs.read(file)).trim(),
      '=====',
      'This report is the worker\'s claim, not a fact. Verify it yourself (run the checks, read the diff) before marking it verified.',
    ].join('\n'),
  )
}

export async function teardown(names: string[] | undefined): Promise<Answer> {
  const $ = host()
  const p = paths()
  const files = await listWorkers($, p)
  const ws = await workers()
  // No names: only this session's workers (the agents dir is shared with other leads); a name list may name any.
  const mine = await ownedNames()
  const onDisk = new Set(files.map(f => f.name))
  const targets = names && names.length > 0 ? names : [...new Set([...mine, ...Object.keys(ws).filter(n => !onDisk.has(n))])]
  if (targets.length === 0) return ok('no workers on record')
  const lines: string[] = []
  for (const n of targets) {
    const pane = files.find(f => f.name === n)?.pane ?? ws[n]?.pane
    stopWatcher(n)
    if (!pane) {
      lines.push(`${n}: not on record`)
      continue
    }
    if (pane === rt.selfPane) {
      lines.push(`${n}: refusing to close the lead's own pane`)
      continue
    }
    if (isSubagentPane(pane)) {
      // No call stops a subagent from here: forget it; one still running finishes on its own.
      const w = ws[n]
      lines.push(`${n}: subagent forgotten${w && ACTIVE.has(w.phase) ? ' (still running: it finishes on its own; stop it from the agents view if needed)' : ''}`)
      await remove($, p.agent(n))
      await dropWorker(n)
      continue
    }
    if (await paneExists($, pane)) {
      try {
        await closePane($, pane)
        lines.push(`${n}: closed ${pane}`)
      } catch (err) {
        lines.push(`${n}: could not close ${pane}: ${(err as Error).message}`)
      }
    } else lines.push(`${n}: pane ${pane} already gone`)
    await remove($, p.agent(n))
    await dropWorker(n)
  }
  if ((await listWorkers($, p)).length === 0) await remove($, p.tab)
  await refreshRun()
  return ok(lines.join('\n'))
}

// ------------------------------------------------------------------ check

export async function check(): Promise<Answer> {
  const $ = host()
  const which = async (bin: string) => (await $.process.run(['sh', '-c', 'command -v "$1"', 'sh', bin]).catch(() => null))?.stdout.trim() || null
  const inHerdr = (await $.env.get('HERDR_ENV')) === '1'
  const env: string[][] = [
    ['inside herdr', inHerdr ? `✅ yes (pane ${rt.selfPane ?? '?'})` : '➖ no'],
    ['inside herdr-core', rt.selfTerminal !== null ? `✅ yes (terminal ${rt.selfTerminal})` : '➖ no'],
  ]
  let cfg: Config
  try {
    cfg = await config()
  } catch (err) {
    return fail(['oh-my-herdr check: the config did not load.', '', table(['Check', 'Result'], [...env, ['config', `⛔ ${(err as Error).message}`]])].join('\n'))
  }
  const kind = await backendOf(cfg)
  env.push(['backend', 'error' in kind ? `⛔ ${kind.error}` : `✅ ${kind.kind}${backendSettingOf(cfg) === 'auto' ? ' (auto)' : ''}`])
  const usesHc = !('error' in kind) && kind.kind === 'hc'
  for (const bin of [usesHc ? 'hc' : 'herdr', 'python3', 'git']) env.push([bin, (await which(bin)) ? '✅ ok' : '⛔ missing'])
  if (usesHc) {
    const core = await $.process.run(['hc', 'server', 'status', '--json'], { timeoutMs: 10_000 }).catch(() => null)
    let version = ''
    try {
      version = String((JSON.parse(core?.stdout ?? '') as { version?: unknown }).version ?? '')
    } catch {
      // not JSON: no core answered
    }
    env.push(['herdr-core', core?.exitCode === 0 && version ? `✅ running (${version})` : '⛔ not running: start it with `hc server start`'])
  }
  const versions = await agentVersions(cfg, true)
  const agents: string[][] = []
  for (const a of new Set(Object.values(cfg.profiles).map(pr => pr.agent))) {
    const spec = cfg.agents[a]
    if (spec?.launch === 'subagent') agents.push([a, 'subagent', '✅ a subagent of this session'])
    else if (!spec) agents.push([a, '', '⛔ unknown agent'])
    else agents.push([a, spec.launch, (await which(spec.bin)) ? `✅ ${code(spec.bin)}${versions[a] ? ` ${versions[a]}` : ''}` : `⛔ missing ${code(spec.bin)}`])
  }
  const problems = configProblems(cfg)
  if (cfg.blockedCheck?.enabled === true && cfg.blockedCheck.url === BLOCKED_CHECK_URL && !(await $.env.get('TYPESAFE_API_KEY'))?.trim()) {
    problems.push('blocked_check is enabled with the default url, but TYPESAFE_API_KEY is not set')
  }
  const reporting = 'error' in kind ? [] : statusReportProblems(cfg, kind.kind, versions)
  const profiles = Object.entries(cfg.profiles).map(([n, pr]) => [
    n,
    pr.agent,
    pr.family,
    providerOf(pr) ?? '-',
    pr.subagentType !== undefined ? `${pr.subagentType} · ${pr.model ?? 'inherit'}` : pr.args.length > 0 ? code(pr.args.join(' ')) : '',
  ])
  const categories = Object.entries(cfg.categories).map(([n, c]) => [n, c.profiles.join(' → ')])
  await refreshQuota()
  const text = [
    `oh-my-herdr check · config ${code(cfg.file)} · ${problems.length === 0 ? 'no problems' : `${problems.length} problem${problems.length === 1 ? '' : 's'}`}`,
    '',
    table(['Check', 'Result'], env),
    ...(problems.length > 0 ? ['', '### Problems', '', ...problems.map(pr => `- ⛔ ${pr}`)] : []),
    ...(reporting.length > 0 ? ['', '### Status reporting', '', ...reporting.map(pr => `- ⚠️ ${pr}`), '', 'Routing skips profiles of those agents and falls through to the next in the category.'] : []),
    '',
    '### Agents',
    '',
    table(['Agent', 'Launch', 'Result'], agents),
    '',
    `### Profiles · at most ${cfg.maxConcurrent || '∞'} workers, ${cfg.maxPanesPerTab} panes a tab`,
    '',
    table(['Profile', 'Agent', 'Family', 'Bills', 'Runs'], profiles),
    '',
    '### Categories · the first usable profile wins',
    '',
    table(['Category', 'Profiles'], categories),
    '',
    '### Quota',
    '',
    formatQuota(cfg, await $.state.quota.get()),
    '',
    `project ${code(paths().root)} · state ${code(paths().omh)} · history ${code(await historyFile())}`,
  ].join('\n')
  return { ok: problems.length === 0, text }
}

export async function quotaReport(): Promise<Answer> {
  const cfg = await config()
  await refreshQuota(undefined, true)
  return ok(formatQuota(cfg, await host().state.quota.get()))
}

// ------------------------------------------------------------------ status capability (T7)

const VERSION = /\d+(?:\.\d+)+(?:-\d+)?/

/** Each used agent's version (null: unknown), from its `version_cmd`; cached for the session, `refresh` reads again. */
export async function agentVersions(cfg: Config, refresh = false): Promise<Record<string, string | null>> {
  if (rt.versions !== null && !refresh) return rt.versions
  const $ = host()
  const out: Record<string, string | null> = {}
  for (const name of new Set(Object.values(cfg.profiles).map(pr => pr.agent))) {
    const cmd = cfg.agents[name]?.version_cmd
    if (!cmd || cmd.length === 0) continue
    const r = await $.process.run(cmd, { timeoutMs: 8_000 }).catch(() => null)
    out[name] = r !== null && r.exitCode === 0 ? (VERSION.exec(`${r.stdout}\n${r.stderr}`)?.[0] ?? null) : null
  }
  rt.versions = out
  return out
}

/** Profiles whose agent cannot report status on the backend in use (so routing falls through them). */
export async function unusableProfiles(cfg: Config): Promise<Set<string>> {
  const out = new Set<string>()
  const declared = Object.values(cfg.agents).some(a => a.reports !== undefined || a.min_version !== undefined)
  if (!declared) return out
  const kind = await backendOf(cfg)
  if ('error' in kind) return out
  const versions = await agentVersions(cfg)
  for (const [name, pr] of Object.entries(cfg.profiles)) {
    const only: Config = { ...cfg, profiles: { [name]: pr } }
    if (statusReportProblems(only, kind.kind, versions).length > 0) out.add(name)
  }
  return out
}

// ------------------------------------------------------------------ lifecycle: approve, finish, close

const iso = async () => new Date(await host().clock.now()).toISOString()

export type Approved = Answer & {
  wake?: string
  /** Background handoff for worktree approval; host runs it with a report callback and handles the final Answer. */
  background?: (report: (text: string) => void) => Promise<Answer>
}

export type ApproveOptions = {
  here?: boolean
  force?: boolean
  /** Overrides for tests. */
  waitTimeoutMs?: number
  blockedTimeoutMs?: number
  approvalWaitMs?: number
  pollMs?: number
  lockStaleMs?: number
  sleep?: (ms: number) => Promise<void>
}

/** Parse `/omh approve [run] [here] [force]` arguments (flags in any order; `force` implies `here`). Pure. */
export function parseApproveArgs(words: readonly string[]): { run?: string; here: boolean; force: boolean } {
  let force = false
  let here = false
  let run: string | undefined
  for (const w of words) {
    if (w === 'force' || w === '--force') force = true
    else if (w === 'here' || w === '--here') here = true
    else if (run === undefined && w !== '') run = w
  }
  return { ...(run !== undefined && { run }), here: here || force, force }
}

// Longer than a launch can take: worktree add, setup and a prompt left open are 10 minutes each at most.
const LAUNCH_LOCK_STALE_MS = 45 * 60_000
const APPROVAL_WAIT_MS = 30_000

const launchLock = (run: string): string => `${paths().run(run)}/.launch.lock`
const alreadyOpening = (run: string): Answer =>
  fail(`run ${run} is already opening a worktree lead; wait for it to finish. If the session that started it is gone, remove ${launchLock(run)} and try again.`)

/** Finished: finished.json exists (omh_status finish). */
async function isFinished(run: string): Promise<boolean> {
  return host().fs.exists(`${paths().run(run)}/finished.json`)
}

/** Whether a launch lock is there and not stale. */
async function launchLocked($: ReturnType<typeof host>, lockDir: string, staleMs: number): Promise<boolean> {
  const st = await $.fs.stat(lockDir).catch(() => null)
  return st !== null && !(st.mtimeMs > 0 && (await $.clock.now()) - st.mtimeMs > staleMs)
}

/** Take the launch lock (a directory naming its owner), a stale one included; the owner's token, or null when it is held. */
async function acquireLaunchLock($: ReturnType<typeof host>, lockDir: string, staleMs: number): Promise<string | null> {
  const mkdir = async () => (await $.process.run(['mkdir', lockDir], { timeoutMs: 5_000 }).catch(() => null))?.exitCode === 0
  if (!(await mkdir())) {
    if (await launchLocked($, lockDir, staleMs)) return null
    await remove($, `${lockDir}/owner`)
    await $.process.run(['rmdir', lockDir], { timeoutMs: 5_000 }).catch(() => undefined)
    if (!(await mkdir())) return null
  }
  const token = `${await $.clock.now()}-${Math.random().toString(36).slice(2)}`
  await $.fs.write(`${lockDir}/owner`, token)
  return token
}

/** Release the lock only while it is still ours: a launch that outlived it must not free the next one's. */
async function releaseLaunchLock($: ReturnType<typeof host>, lockDir: string, token: string): Promise<void> {
  if ((await readText($, `${lockDir}/owner`)) !== token) return
  await remove($, `${lockDir}/owner`)
  await $.process.run(['rmdir', lockDir], { timeoutMs: 5_000 }).catch(() => undefined)
}

/** Approve and bind in the current session (the original in-place flow). */
async function approveHere(target: string | null, rawRunId: string | undefined, force: boolean): Promise<Approved> {
  const $ = host()
  const p = paths()
  if (target !== null) {
    if (await isClosed(target)) return fail(`run ${target} is closed. Draft new work with a "name" (omh_status action "draft") and approve that.`)
    const other = await otherLiveLead(target)
    if (other !== null && !force) {
      return fail(`run ${target} is led by a live session (${other}). Approve it from there, or take it over with "/omh approve ${target} force".`)
    }
    if (p.boundRun !== null && target !== p.boundRun && !(await isClosed(p.boundRun)) && !(await isFinished(p.boundRun))) {
      return fail(
        `this session is bound to run ${p.boundRun}, which is neither finished nor closed. Finish it (omh_status finish) and close it (/omh close) first, or approve ${target} from another session.`,
      )
    }
  }
  // A worktree lead is bound from its start (OMH_RUN): its first approval is not an "again".
  const before = target !== null && (await hasText($, p.approval(target)))
  const a = await approvePlan(target ?? rawRunId)
  if (!a.ok || a.run === undefined) return a
  const run = a.run
  await logEvent('approved', run, { file: a.file, ...(force && { force: true }) })
  await markLead('approved', run)
  // A plan.json that already exists means this is a re-approval: the waves are derived, so the lead carries on.
  const next = (await $.fs.exists(p.plan(run)))
    ? `plan.json already exists: continue the current wave (omh_status shows it); call omh_status action "plan" again only if the edit changed the tasks.`
    : `Derive the waves from ${a.file} with omh_status action "plan", then dispatch the first wave.`
  // The same session approving again (after editing plan.md) keeps its binding.
  if (p.boundRun === run) {
    const what = before ? `plan.md of ${run} approved again.` : `plan.md approved (/omh approve). You lead run ${run}, working in ${p.root}.`
    return { ok: true, text: a.text, wake: `${what} ${next}` }
  }
  await bindRun(run, p.root)
  return {
    ok: true,
    text: `${a.text}\nthis session now leads ${run}, in ${p.root}.`,
    wake: `plan.md approved (/omh approve). You now lead run ${run}, working in ${p.root}. ${next}`,
  }
}

/**
 * /omh approve [run] [here] [force]:
 *   1. Session bound to this run: approves in place.
 *   2. `here`, `force`, or `worktree.on_approve: false`: approves and binds this session.
 *   3. Not a git repo or no usable backend: approves in this session with a note saying why.
 *   4. Another live lead with a pending draft: drops `.omh/approvals/<run>` for it; no draft: refuses.
 *   5. Otherwise: fast checks + per-run lock, returns immediately with a background worktree handoff.
 */
export async function approveRun(runId?: string, optsOrForce: boolean | ApproveOptions = false): Promise<Approved> {
  const $ = host()
  const p = paths()
  const opts: ApproveOptions = typeof optsOrForce === 'boolean' ? { force: optsOrForce } : optsOrForce
  const force = opts.force === true
  const here = opts.here === true || force
  const explicit = runId !== undefined && runId.trim() !== ''
  const target = explicit ? await findRun($, p, runId.trim()) : await openRun()

  if (target === null) {
    return approveHere(null, runId, force)
  }

  // Case 1: session is already bound to this run -> unchanged, approve in place.
  if (p.boundRun === target) {
    return approveHere(target, runId, force)
  }

  const cfg = await config().catch(() => null)

  // Case 2: explicit `here`/`force` or worktree.on_approve disabled -> bind this session.
  if (here || cfg?.worktree.onApprove === false) {
    if (!force && (await launchLocked($, launchLock(target), opts.lockStaleMs ?? LAUNCH_LOCK_STALE_MS))) return alreadyOpening(target)
    return approveHere(target, runId, force)
  }

  if (await isClosed(target)) {
    return fail(`run ${target} is closed. Draft new work with a "name" (omh_status action "draft") and approve that.`)
  }

  // Case 4: another live lead already owns this run.
  const other = await otherLiveLead(target)
  if (other !== null) {
    const draft = await readText($, p.draft(target))
    if (draft !== null && draft.trim() !== '') {
      await writeAtomic($, `${p.omh}/approvals/${target}`, `${draftDigest(draft)}\n`)
      return ok(`dropped approval for run ${target} (led by ${other}); its lead will approve and resume it.`)
    }
    return fail(`run ${target} is led by a live session (${other}) and has no pending draft. Approve it from there, or take it over with "/omh approve ${target} force".`)
  }

  // Case 3: not a git repo, or no usable backend -> existing behaviour with one-line reason.
  const repo = await repoName($, p.root)
  // `auto` means hc even outside it (for workers); a new lead needs a window the user is looking at.
  const outside = (await $.env.get('HERDR_ENV')) !== '1' && rt.selfTerminal === null
  const backend = cfg === null ? { error: 'config could not be loaded' } : outside ? { error: 'not running in herdr or a herdr-core terminal' } : await backendOf(cfg)
  if (repo === null || 'error' in backend) {
    const why = repo === null ? 'not a git repository' : 'error' in backend ? backend.error : 'no backend'
    const res = await approveHere(target, runId, force)
    return res.ok ? { ...res, text: `note: approving in this session (${why}).\n${res.text}` } : res
  }

  // Case 5: hand off to a new lead in a linked git worktree.
  const run = target
  if (await isFinished(run)) {
    return fail(`run ${run} is already finished. Close it with /omh close ${run} or draft a new run.`)
  }

  const draft = await readText($, p.draft(run))
  const hasDraft = draft !== null && draft.trim() !== ''
  const planMd = await readText($, p.planMd(run))
  const hasPlan = planMd !== null && planMd.trim() !== ''
  if (!hasDraft && !hasPlan) {
    return fail(`run ${run} has no draft to approve (${p.draft(run)}); ask the lead to draft one first`)
  }
  if (!hasDraft && hasPlan && !isApproved(planMd, await readText($, p.approval(run)))) {
    const re = await approvePlan(run)
    if (!re.ok) return re
    await logEvent('approved', run, { file: re.file })
  }
  const expectedDigest = hasDraft ? draftDigest(draft) : null

  const existing = await existingWorktree($, { root: p.root, directory: cfg!.worktree.directory, run })
  let untrackedNote = ''
  if (existing === null) {
    let changes: Awaited<ReturnType<typeof trackedChanges>>
    try {
      changes = await trackedChanges($, p.root)
    } catch (err) {
      return fail(`could not check git status in ${p.root}: ${(err as Error).message}`)
    }
    if (changes.tracked.length > 0) {
      const shown = changes.tracked.slice(0, 10)
      const extra = changes.tracked.length > shown.length ? `\n- … and ${changes.tracked.length - shown.length} more` : ''
      return fail(
        `cannot open a worktree for ${run}: uncommitted changes in tracked files would not be carried over:\n` +
          `${shown.map(f => `- ${f}`).join('\n')}${extra}\n` +
          `Commit them first, or run \`/omh approve ${run} here\` to approve in this checkout.`,
      )
    }
    if (changes.hasUntracked) {
      untrackedNote = `\nnote: ${changes.untracked.length} untracked file${changes.untracked.length === 1 ? '' : 's'} in ${p.root} will not be copied to the worktree.`
    }
  }

  const lockDir = launchLock(run)
  const lock = await acquireLaunchLock($, lockDir, opts.lockStaleMs ?? LAUNCH_LOCK_STALE_MS)
  if (lock === null) return alreadyOpening(run)
  rt.handingOff.add(run)
  await markLead('approved', run) // what this session spent on the plan; the new lead marks its own start

  const absOmh = p.omh.startsWith('/') ? p.omh : `${p.root.replace(/\/+$/, '')}/${p.omh}`
  const pollMs = Math.max(1, opts.pollMs ?? 1_000)
  const sleep =
    opts.sleep ??
    (async (ms: number) => {
      await $.process.run(['sleep', String(Math.max(0.05, ms / 1000))], { timeoutMs: ms + 5_000 }).catch(() => undefined)
    })

  const clearCurrentRun = async () => {
    if (p.boundRun === null && (await $.fs.read(p.currentRun).catch(() => '')).trim() === run) {
      await remove($, p.currentRun)
    }
    await refreshRun().catch(() => undefined)
  }

  const background = async (report: (text: string) => void): Promise<Answer> => {
    try {
      const wt = await ensureWorktree($, { root: p.root, directory: cfg!.worktree.directory, run })
      if ('error' in wt) {
        return fail(`could not open worktree for ${run}: ${wt.error}`)
      }

      const leadCmd = cfg!.worktree.leadCommand ?? (cfg!.host === 'opencode' ? ['opencode'] : ['claude'])
      const leadBin = leadCmd[0]?.split('/').pop() ?? ''
      if (leadBin === 'claude' && (cfg!.agents.claude === undefined || cfg!.agents.claude.trust === 'claude-json')) {
        const trustErr = await claudeTrustProblem($, wt.path, cfg!.agents.claude?.env ?? {})
        if (trustErr !== null) {
          return fail(`${trustErr}\nWorktree kept at ${wt.path} (branch ${wt.branch}). Fix trust and retry \`/omh approve ${run}\`.`)
        }
      }

      if (cfg!.worktree.setup !== null && cfg!.worktree.setup.trim() !== '') {
        const setupRes = await runSetup($, { path: wt.path, command: cfg!.worktree.setup })
        if (!setupRes.ok) {
          return fail(`${setupRes.error}\nWorktree kept at ${wt.path} (branch ${wt.branch}). Fix the issue and retry \`/omh approve ${run}\`.`)
        }
      }

      let pane: string
      try {
        const started = await startLead($, {
          kind: backend.kind,
          run,
          cwd: wt.path,
          command: leadCmd,
          repoRoot: await mainCheckout($, p.root), // herdr opens worktrees from the main checkout only
          label: run,
          omhDir: absOmh,
        })
        pane = started.pane
      } catch (err) {
        return fail(`could not start lead for ${run}: ${(err as Error).message}\nWorktree kept at ${wt.path} (branch ${wt.branch}). Retry with \`/omh approve ${run}\`.`)
      }

      const waited = await waitForLead($, {
        run,
        pane,
        root: wt.path,
        ...(opts.waitTimeoutMs !== undefined && { timeoutMs: opts.waitTimeoutMs }),
        ...(opts.blockedTimeoutMs !== undefined && { blockedTimeoutMs: opts.blockedTimeoutMs }),
        pollMs,
        readLead: r => readLead(r),
        sleep,
        onBlocked: () => {
          report(`lead for ${run} (${pane}) is waiting on a prompt (trust folder or login dialog). Answer it in that terminal; still waiting up to 10 minutes.`)
        },
      })
      if (!waited.ok) {
        await closePane($, pane).catch(() => undefined)
        return fail(
          `lead for ${run} did not bind in ${wt.path} (branch ${wt.branch}): ${waited.reason}. ` +
            `Closed ${pane}; worktree kept at ${wt.path}. Retry with \`/omh approve ${run}\`.` +
            (waited.screen.trim() ? `\nScreen:\n${excerpt(waited.screen, 10)}` : ''),
        )
      }

      if (expectedDigest !== null) {
        const latestDraft = await readText($, p.draft(run))
        if (latestDraft === null || draftDigest(latestDraft) !== expectedDigest) {
          return fail(
            `draft for ${run} changed while opening the worktree; did not approve it. ` +
              `Review the draft and run \`/omh approve ${run}\` again (lead ${pane} is running in ${wt.path}).`,
          )
        }
        const dropFile = `${p.omh}/approvals/${run}`
        const rejectedFile = `${dropFile}.rejected`
        await remove($, rejectedFile)
        await writeAtomic($, dropFile, `${expectedDigest}\n`)

        const waitMs = opts.approvalWaitMs ?? APPROVAL_WAIT_MS
        const deadline = (await $.clock.now()) + waitMs
        const maxPolls = Math.max(1, Math.ceil(waitMs / pollMs))
        for (let i = 0; i < maxPolls; i++) {
          const approved = (await readText($, p.approval(run)))?.trim()
          if (approved === expectedDigest) {
            await clearCurrentRun()
            return ok(`approved ${run} in worktree ${wt.path} (branch ${wt.branch}, lead ${pane}).`)
          }
          if (await $.fs.exists(rejectedFile)) {
            return fail(`approval for ${run} was rejected by lead ${pane} in ${wt.path} (${rejectedFile}).`)
          }
          if ((await $.clock.now()) >= deadline) break
          await sleep(pollMs)
        }
        const finalApproved = (await readText($, p.approval(run)))?.trim()
        if (finalApproved === expectedDigest) {
          await clearCurrentRun()
          return ok(`approved ${run} in worktree ${wt.path} (branch ${wt.branch}, lead ${pane}).`)
        }
        if (await $.fs.exists(rejectedFile)) {
          return fail(`approval for ${run} was rejected by lead ${pane} in ${wt.path} (${rejectedFile}).`)
        }
        if (!(await leadLive(pane))) {
          await remove($, dropFile) // nobody is left to claim it, and this session must not
          return fail(`lead ${pane} for ${run} ended before it approved the run; worktree kept at ${wt.path}. Retry with \`/omh approve ${run}\`.`)
        }
        return fail(`dropped approval for ${run} to lead ${pane} in ${wt.path}, but did not see plan.approved within ${Math.round(waitMs / 1000)}s; check that terminal.`)
      }

      // No draft (plan already approved): wake the newly bound lead directly.
      const next = (await $.fs.exists(p.plan(run)))
        ? `plan.json already exists: continue the current wave (omh_status shows it); call omh_status action "plan" again only if the edit changed the tasks.`
        : `Derive the waves from ${p.planMd(run)} with omh_status action "plan", then dispatch the first wave.`
      const wakeText = `plan.md approved (/omh approve). You now lead run ${run}, working in ${wt.path}. ${next}`
      try {
        await sendLeadPrompt($, pane, wakeText)
      } catch (err) {
        return fail(`lead ${pane} bound to ${run} in ${wt.path}, but could not be woken: ${(err as Error).message}`)
      }
      await clearCurrentRun()
      return ok(`started lead ${pane} for ${run} in worktree ${wt.path} (branch ${wt.branch}).`)
    } finally {
      rt.handingOff.delete(run)
      await releaseLaunchLock($, lockDir, lock)
    }
  }

  const openingText = existing
    ? `opening worktree for ${run} (reusing ${existing.path})...`
    : `opening worktree for ${run}...${untrackedNote}`
  return { ok: true, text: openingText, background }
}

type Dropped = { run: string; text: string; wake?: string }

const sessionTag = () => (leadId() ?? 'lead').replace(/[^A-Za-z0-9_-]/g, '_')

/** An approval for a run nobody is bound to: plan.md is written and the event logged; the session that later runs /omh approve <run> binds. */
async function approveUnbound(run: string): Promise<Approved> {
  const a = await approvePlan(run)
  if (!a.ok || a.run === undefined) return a
  await logEvent('approved', a.run, { file: a.file, drop: true })
  return { ok: true, text: `${a.text}\nNo session leads ${a.run} yet: /omh approve ${a.run} in the session that will lead it.` }
}

/**
 * Approvals dropped as files (.omh/approvals/<run> holding the draft digest) by something outside: a good
 * digest approves the run, a bad one renames the file to <run>.rejected. A session claims a file by an atomic
 * rename first, so two sessions never both act on it. The session bound to the run, or the unbound one drafting
 * it (its open run, when no other live lead is bound to it), approves it with approveRun: that binds and wakes it.
 * A run nobody is bound to or drafting is approved without binding, by whichever session claims it first; a run
 * another live session is bound to is left for that session, and so is the current-run draft of a (possibly
 * unbound) session, when this one is bound elsewhere. A file for a closed run is rejected.
 */
export async function pollApprovals(): Promise<Dropped[]> {
  const $ = host()
  const p = paths()
  const dir = `${p.omh}/approvals`
  let entries: { name: string; kind: string }[]
  try {
    entries = await $.fs.list(dir)
  } catch {
    return []
  }
  // Nothing to claim: no run lookups on the idle poll.
  // Dotfiles are temp files still being written (`.<run>.tmp`), renamed into place when complete.
  entries = entries.filter(e => e.kind === 'file' && !e.name.startsWith('.') && !e.name.includes('.claimed-') && !e.name.endsWith('.rejected'))
  if (entries.length === 0) return []
  const done: Dropped[] = []
  for (const e of entries) {
    const run = e.name
    if (rt.handingOff.has(run)) continue // dropped by this session for the lead it is opening
    const closed = await isClosed(run)
    const other = closed || p.boundRun === run ? null : await otherLiveLead(run)
    const mine = !closed && (p.boundRun === run || (p.boundRun === null && other === null && (await openRun()) === run))
    if (!closed && !mine) {
      if (other !== null) continue // another live session's run: leave the file for it
      // A bound session leaves the shared current-run draft to the unbound session that is drafting it.
      if (p.boundRun !== null && (await $.fs.read(p.currentRun).catch(() => '')).trim() === run && (await readLead(run)) === null) continue
    }
    const claimed = `${dir}/${run}.claimed-${sessionTag()}`
    const mv = await $.process.run(['mv', `${dir}/${run}`, claimed], { timeoutMs: 5_000 }).catch(() => null)
    if (mv === null || mv.exitCode !== 0) continue // another session got it
    const digest = (await $.fs.read(claimed).catch(() => '')).trim()
    const draft = await readText($, p.draft(run))
    if (closed || draft === null || draftDigest(draft) !== digest) {
      const why = closed ? 'the run is closed' : draft === null ? 'no draft' : 'the digest does not match the draft'
      await $.process.run(['mv', claimed, `${dir}/${run}.rejected`], { timeoutMs: 5_000 }).catch(() => null)
      await logEvent('approval_rejected', run, { digest })
      $.ui.log(`oh-my-herdr: approval for ${run} rejected: ${why}`)
      done.push({ run, text: `approval for ${run} rejected: ${why}` })
      continue
    }
    await remove($, claimed)
    // `here`: the contract says the session that claims the file approves and leads the run; no worktree is opened for it.
    const a = mine ? await approveRun(run, { here: true }) : await approveUnbound(run)
    done.push({ run, text: a.text, ...(a.wake !== undefined && { wake: a.wake }) })
  }
  return done
}

/** omh_status finish: the run's last gate has passed: record finished.json. The user then closes the run. */
export async function finishRun(): Promise<Answer> {
  const $ = host()
  const p = paths()
  const run = p.boundRun ?? (await currentRun())
  if (run === null) return fail('no run to finish: this session has no plan.json run')
  const plan = await loadPlan(run)
  if (!plan) return fail(`run ${run} has no plan.json`)
  const gates = await readGates($, p, run)
  const open = plan.waves.filter(w => !gates.has(w.id))
  if (open.length > 0) return fail(`wave(s) ${open.map(w => w.id).join(', ')} of run ${run} have no passed gate yet: verify them and use omh_status action "gate" first`)
  await writeJson($, `${p.run(run)}/finished.json`, { at: await iso() })
  await logEvent('finished', run)
  await markLead('finished', run)
  const usage = await recordUsage(run)
  return ok(`run ${run} finished. The user closes it with /omh close (nothing is merged or removed).${usage === null ? '' : `\n${usageLine(usage)}`}`)
}

/**
 * /omh close [run] [force]: tear down the run's workers, write closed.json, and unbind this session if it
 * is bound to the run. Never touches git. An unfinished run needs force.
 */
export async function closeRun(runId?: string, force = false): Promise<Answer> {
  const $ = host()
  const p = paths()
  const run = runId !== undefined && runId.trim() !== '' ? await findRun($, p, runId.trim()) : (p.boundRun ?? (await openRun()))
  if (run === null) return fail(`no run${runId ? ` '${runId}'` : ''} to close`)
  if (await isClosed(run)) return fail(`run ${run} is already closed`)
  if (!(await isFinished(run)) && !force) return fail(`run ${run} is not finished (no omh_status finish yet). Close it anyway with "/omh close ${run} force".`)
  // Another live lead is still bound to this run: only force closes it from here.
  const other = await otherLiveLead(run)
  if (other !== null && !force && p.boundRun !== run) {
    return fail(`run ${run} is led by a live session (${other}), not this one. Close it from there, or take it over with "/omh close ${run} force".`)
  }
  const lead = await readLead(run)
  const linked = lead?.root ? await linkedWorktreeOf($, p.root, lead.root) : null
  const mine = Object.values(await workers()).filter(w => w.run === run).map(w => w.name)
  const files = (await listWorkers($, p)).filter(f => f.run === run).map(f => f.name)
  const names = [...new Set([...mine, ...files])]
  const lines: string[] = []
  if (names.length > 0) lines.push((await teardown(names)).text)
  await writeJson($, `${p.run(run)}/closed.json`, { at: await iso(), forced: force })
  await logEvent('closed', run, { forced: force })
  await recordUsage(run) // the last chance to count an unfinished run, before the agents delete their logs
  await remove($, p.runStatus(run)) // a closed run leaves the status summary
  if (p.boundRun === run) await unbindRun()
  else await refreshRun()
  lines.push(`run ${run} closed.`)
  if (linked !== null) {
    lines.push(`worktree kept at ${linked.path}${linked.branch ? ` (branch ${linked.branch})` : ''} — not merged or removed.${linked.branch === `omh/${run}` ? ` Once it is merged, \`/omh clean ${run}\` from another checkout removes it.` : ''}`)
  }
  return ok(lines.join('\n'))
}
