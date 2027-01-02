// GENERATED FILE - do not edit; source: /core/usage.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// What a run cost in tokens, counted from the agents' own session logs when a gate passes and when the
// run is finished or closed. scripts/omh-usage.py reads the logs; this file says what to look for and
// keeps the answer in runs/<run>/usage.json.
//
// A worker is found by the prompt omh sent it. The lead works on a run in between other things, so its
// tokens are split by time: everything it used up to a milestone (a mark) belongs to that milestone.
// That makes the lead's share an estimate. What could not be counted is listed in `unknown`, never as 0.

import { appendLine, readJson, writeJson, type DispatchFile } from './files'
import { table } from './md'
import { SCOUT_RUN } from './plan'
import { config, host, leadId, loadPlan, paths } from './runtime'

export type Tokens = { input: number; cache_read: number; cache_write: number; output: number; responses: number }
/** Tokens by model name. */
export type Models = Record<string, Tokens>

/** `planning`, `wave <n>` or `finish`. `null`: not known. */
export type PhaseUsage = { phase: string; lead: Models | null; workers: Record<string, Models | null> }

export type RunUsage = {
  at: number
  /** The sum of what is known. */
  total: Models
  phases: PhaseUsage[]
  /** What is missing from the numbers, e.g. `T3`, `T4 (1 of 2 attempts)`, `lead`. */
  unknown: string[]
}

export type MarkKind = 'draft' | 'approved' | 'gate' | 'finished' | 'scout'

/** One line of .omh/lead-marks.jsonl. A scout is dispatched before its run may exist, so it names none. */
export type LeadMark = { at: number; run: string | null; mark: MarkKind; wave?: number; task?: string; session: string; log: string | null }

type Answer = {
  tasks: Record<string, { prompts: number; models: Models }>
  leads: Record<string, Models>
  read: string[]
}

const SCAN_TIMEOUT_MS = 60_000
const DAY_MS = 86_400_000

/** Note that this session's lead reached a milestone. Never throws: counting must not stop the work. */
export async function markLead(mark: MarkKind, run: string | null, extra: { wave?: number; task?: string; at?: number } = {}): Promise<void> {
  try {
    const $ = host()
    const log = (await $.session.log?.().catch(() => null)) ?? null
    const line: LeadMark = { at: await $.clock.now(), run, mark, session: leadId() ?? 'lead', log, ...extra }
    await appendLine($, paths().leadMarks, JSON.stringify(line))
  } catch (err) {
    note(err)
  }
}

const note = (err: unknown) => host().ui.log(`oh-my-herdr: tokens not counted: ${(err as Error).message}`)

async function readMarks(): Promise<LeadMark[]> {
  const text = await host().fs.read(paths().leadMarks).catch(() => '')
  const out: LeadMark[] = []
  for (const line of text.split('\n')) {
    try {
      const m = JSON.parse(line) as LeadMark
      if (typeof m.at === 'number') out.push(m)
    } catch {
      // empty, or cut short by a crash
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

function phaseOf(m: LeadMark): string {
  return m.mark === 'gate' ? `wave ${m.wave}` : m.mark === 'finished' ? 'finish' : 'planning'
}

/** Where each agent keeps its session logs, by format. */
async function logDirs(): Promise<Record<string, string[]>> {
  const $ = host()
  const home = (await $.env.get('HOME')) ?? ''
  const agents = Object.values((await config().catch(() => null))?.agents ?? {})
  const own = (name: string) => agents.flatMap(a => (a.env?.[name] ? [a.env[name]] : []))
  const uniq = (dirs: string[], sub: string) => [...new Set(dirs)].map(d => `${d.replace(/\/+$/, '')}/${sub}`)
  return {
    claude: uniq([(await $.env.get('CLAUDE_CONFIG_DIR')) || `${home}/.claude`, ...own('CLAUDE_CONFIG_DIR')], 'projects'),
    pi: uniq(
      [
        (await $.env.get('SENPI_CODING_AGENT_DIR')) || `${home}/.senpi/agent`,
        (await $.env.get('PI_CODING_AGENT_DIR')) || `${home}/.pi/agent`,
        ...own('SENPI_CODING_AGENT_DIR'),
        ...own('PI_CODING_AGENT_DIR'),
      ],
      'sessions',
    ),
    agy: [`${home}/.gemini/antigravity-cli/brain`],
  }
}

/** The start of the day before the run was named (ids begin with their date); older logs cannot be its own. */
function runStart(run: string): number {
  const d = /^(\d{4})(\d{2})(\d{2})-/.exec(run)
  return d === null ? 0 : Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3])) - DAY_MS
}

const responses = (m: Models | null | undefined) => Object.values(m ?? {}).reduce((n, t) => n + t.responses, 0)

/** The fuller of two counts: agents delete old logs, so a later scan may find less than an earlier one. */
const fuller = (now: Models | undefined, before: Models | null | undefined): Models | null =>
  responses(now) >= responses(before) && now !== undefined ? now : (before ?? null)

export function sum(parts: ReadonlyArray<Models | null>): Models {
  const out: Models = {}
  for (const part of parts) {
    for (const [model, t] of Object.entries(part ?? {})) {
      const o = (out[model] ??= { input: 0, cache_read: 0, cache_write: 0, output: 0, responses: 0 })
      for (const k of Object.keys(o) as Array<keyof Tokens>) o[k] += t[k]
    }
  }
  return out
}

export async function readUsage(run: string): Promise<RunUsage | null> {
  return readJson<RunUsage>(host(), paths().usage(run))
}

/** Count the run again from the logs and write usage.json. Null when it could not be counted; never throws. */
export async function recordUsage(run: string): Promise<RunUsage | null> {
  try {
    return await count(run)
  } catch (err) {
    note(err)
    return null
  }
}

async function count(run: string): Promise<RunUsage | null> {
  const $ = host()
  const p = paths()
  const plan = await loadPlan(run)
  if (plan === null) return null
  const since = runStart(run)

  // Which worker tasks, in which phase.
  const jobs: Array<{ key: string; phase: string; brief: string; since: number; attempts: number }> = []
  for (const wave of plan.waves) {
    for (const t of wave.tasks) {
      const d = await readJson<DispatchFile>($, p.dispatch(run, t.id))
      if (d !== null) jobs.push({ key: t.id, phase: `wave ${wave.id}`, brief: p.brief(run, t.id), since, attempts: d.retries + 1 })
    }
  }

  // The lead's sessions: each one's marks in order. A scout belongs to the milestone that follows it.
  const sessions = new Map<string, LeadMark[]>()
  for (const m of await readMarks()) {
    const id = m.log ?? m.session
    sessions.set(id, [...(sessions.get(id) ?? []), m])
  }
  const leads: Array<{ log: string; marks: Array<{ at: number; key: string | null }> }> = []
  const own: LeadMark[] = []
  for (const marks of sessions.values()) {
    const milestones = marks.filter(m => m.mark !== 'scout')
    const mine = milestones.filter(m => m.run === run)
    if (mine.length === 0) continue
    own.push(...mine)
    if (mine[0]!.log !== null) leads.push({ log: mine[0]!.log, marks: milestones.map(m => ({ at: m.at, key: m.run === run ? phaseOf(m) : null })) })
    for (const s of marks) {
      if (s.mark !== 'scout' || s.task === undefined) continue
      const next = milestones.find(m => m.at >= s.at)
      if (next?.run !== run || jobs.some(j => j.key === s.task)) continue
      jobs.push({ key: s.task, phase: phaseOf(next), brief: p.brief(SCOUT_RUN, s.task), since: s.at - 1_000, attempts: 1 })
    }
  }
  // A run that began before marks were kept: its first gate would take in everything since the session started.
  const started = own.some(m => m.mark === 'draft' || m.mark === 'approved')

  const request = {
    since,
    dirs: await logDirs(),
    tasks: Object.fromEntries(jobs.map(j => [j.key, { brief: j.brief, since: j.since }])),
    leads: started ? leads : [],
  }
  const script = `${$.plugin.root}/skills/oh-my-herdr/scripts/omh-usage.py`
  const res = await $.process.run(['python3', '-I', script], { stdin: JSON.stringify(request), timeoutMs: SCAN_TIMEOUT_MS })
  if (res.exitCode !== 0) throw new Error(res.stderr.trim().split('\n').at(-1) || `omh-usage.py exited ${res.exitCode}`)
  const found = JSON.parse(res.stdout) as Answer

  const before = await readUsage(run)
  const old = (phase: string) => before?.phases.find(x => x.phase === phase)
  const unknown: string[] = []
  const phases = ['planning', ...plan.waves.map(w => `wave ${w.id}`), 'finish'].map((phase): PhaseUsage => {
    const workers: PhaseUsage['workers'] = {}
    for (const j of jobs.filter(x => x.phase === phase)) {
      const hit = found.tasks[j.key]
      const models = fuller(responses(hit?.models) > 0 ? hit!.models : undefined, old(phase)?.workers[j.key])
      workers[j.key] = models
      if (models === null) unknown.push(j.key)
      else if (hit !== undefined && hit.prompts < j.attempts) unknown.push(`${j.key} (${hit.prompts} of ${j.attempts} attempts)`)
    }
    return { phase, lead: fuller(found.leads[phase], old(phase)?.lead), workers }
  })
  if (!started || found.read.length < leads.length || own.some(m => m.log === null)) unknown.push('lead')
  else if (!own.some(m => m.mark === 'draft')) unknown.push('planning')

  const usage: RunUsage = {
    at: await $.clock.now(),
    total: sum(phases.flatMap(x => [x.lead, ...Object.values(x.workers)])),
    phases: phases.filter(x => x.lead !== null || Object.keys(x.workers).length > 0),
    unknown,
  }
  await writeJson($, p.usage(run), usage)
  return usage
}

// ------------------------------------------------------------------ text

export function short(n: number): string {
  if (n < 1_000) return String(n)
  if (n < 999_500) return `${(n / 1_000).toFixed(n < 99_950 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(n < 99_950_000 ? 1 : 0)}M`
}

const missing = (u: RunUsage) => (u.unknown.length > 0 ? ` Not counted: ${u.unknown.join(', ')}.` : '')

/** One line: a phase (or the whole run) by model. */
export function usageLine(u: RunUsage, phase?: string): string {
  const one = phase === undefined ? null : (u.phases.find(x => x.phase === phase) ?? null)
  const models = one === null ? u.total : sum([one.lead, ...Object.values(one.workers)])
  const parts = Object.entries(models).map(([m, t]) => `${m} ${short(t.input + t.cache_write)} in, ${short(t.cache_read)} cached, ${short(t.output)} out`)
  return `Tokens${one === null ? '' : ` of ${phase}`}: ${parts.length > 0 ? `${parts.join('; ')}.` : 'none counted.'}${missing(u)}`
}

/** The full table: each phase's lead and workers by model, then the total. */
export function usageTable(u: RunUsage): string {
  const rows: string[][] = []
  const put = (phase: string, who: string, models: Models | null) => {
    if (models === null) rows.push([phase, who, 'unknown', '', '', '', ''])
    else for (const [m, t] of Object.entries(models)) rows.push([phase, who, m, short(t.input), short(t.cache_read), short(t.cache_write), short(t.output)])
  }
  for (const x of u.phases) {
    if (x.lead !== null) put(x.phase, 'lead (estimate)', x.lead)
    for (const [task, models] of Object.entries(x.workers)) put(x.phase, task, models)
  }
  put('total', '', u.total)
  return ['### Tokens', '', table(['Phase', 'Who', 'Model', 'Input', 'Cache read', 'Cache write', 'Output'], rows), ...(u.unknown.length > 0 ? ['', missing(u).trim()] : [])].join('\n')
}
