// GENERATED FILE - do not edit; source: /core/text.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// What the lead reads: wake-up messages, the status summary, the /ulw opening prompt. Pure.

import type { OmhDiagnosis, OmhRunSummary, OmhRunView, OmhTaskStatus, OmhWaveView, OmhWorker } from './types'
import { configHost, type ConfigHost } from './config'
import { code, table } from './md'
import { isSubagentWorker, subagentIdOf } from './subagent'

const ICON: Record<OmhTaskStatus, string> = {
  pending: '⏳',
  working: '🔄',
  blocked: '⚠️',
  alert: '❗',
  reported: '📝',
  verified: '✅',
  abandoned: '✖️',
}

/**
 * The prompt a worker is sent for a task: where its brief is, what it owns, where to write the report and the
 * one-line reply, spelled out so the worker needs nothing from the brief to hand its result back. A subagent's
 * final reply is the report (the mod saves it), so it is told not to write the file.
 */
export function handoffPrompt(o: { brief: string; result: string; owns: string[]; scout: boolean; subagent: boolean }): string {
  const owns = o.scout ? 'no files (read-only)' : o.owns.length > 0 ? o.owns.join(', ') : 'no files listed: change nothing outside what the task needs'
  const head = `Your task is in ${o.brief}: read it and do it. You own: ${owns}.`
  const scout = o.scout ? ` You are a read-only scout: do not create, change or delete any project file; your only write is ${o.subagent ? 'your final reply' : o.result}.` : ''
  if (o.subagent) {
    return [
      head + scout,
      `When you are finished, or cannot continue, your final reply is your report (what you did or found, files changed, how you verified it, open questions): oh-my-herdr saves it to ${o.result}, so do not write that file yourself.`,
      'If you cannot continue, start your final reply with `BLOCKED: <one-sentence reason>`.',
    ].join('\n')
  }
  return [
    head + scout,
    `When you are finished, or cannot continue, write your report to ${o.result}`,
    '(what you did or found, files changed, how you verified it, open questions),',
    `then reply with exactly one line: DONE ${o.result} or BLOCKED <one-sentence reason>.`,
  ].join(' ') // one line: a newline typed into a pane could submit the prompt early
}

export function alertText(w: OmhWorker, phase: string, d: OmhDiagnosis, screen: string): string {
  return [
    `[oh-my-herdr] ⚠ worker \`${w.name}\`${w.task ? ` (task ${w.task})` : ''} is **${phase}**.`,
    `Diagnosis: **${d.verdict}** — ${d.evidence}`,
    `Hint: ${d.hint}`,
    ...(screen.trim() ? ['Screen (last lines):', '```', screen.trim(), '```'] : []),
    'Do not answer dialogs that change files or permissions without asking the user. Other workers keep running; you will be woken again when the wave settles.',
  ].join('\n')
}

/** A task handed back undone: sent at once, since the rest of the wave may take long. */
export function blockedReportText(w: OmhWorker, reason: string): string {
  return [
    `[oh-my-herdr] ⚠ worker \`${w.name}\` (task ${w.task}) handed its task back as **BLOCKED**: ${reason}`,
    `\`omh_collect\` ${w.task} and read why. If you can clear the problem, \`omh_dispatch\` the task again with \`worker: ${w.name}\` so it keeps its context. The other workers keep running; you will be woken again when the wave settles.`,
  ].join('\n')
}

const minutesOf = (ms: number): number => Math.max(0, Math.round(ms / 60_000))

/**
 * The overtime reminder: the task is still out, the lead decides. It names the worker, how long it
 * has been out against the limit, shows the screen, and the three ways out (extend, re-dispatch or
 * abandon, recheck a wrong phase).
 */
export function overtimeText(w: OmhWorker, screen: string, at: number): string {
  const elapsed = w.dispatchedAt !== null ? at - w.dispatchedAt : 0
  const limit = w.overtimeMs
  return [
    `[oh-my-herdr] ⏰ overtime: worker \`${w.name}\`${w.task ? ` (task ${w.task})` : ''} is out ${minutesOf(elapsed)} min, limit ${minutesOf(limit)} min.`,
    `It is still **${w.phase}**: the worker keeps running and nothing was stopped.`,
    ...(screen.trim() ? ['Screen (last lines):', '```', screen.trim(), '```'] : []),
    'Check the screen before deciding. If it is fine, keep it going: `omh_status` action `extend` with `task` (optional `minutes`, default one more limit).',
    'If it is stuck, re-dispatch the task, or `omh_status` action `abandon` it with a quality note. If the phase looks wrong (it finished or is working again), call `omh_status` action `recheck` with its task.',
  ].join('\n')
}

export function settleText(run: OmhRunView, wave: OmhWaveView, workers: Record<string, OmhWorker>): string {
  const rows = wave.tasks.map(t => {
    const w = t.worker ? workers[t.worker] : undefined
    const detail =
      t.status === 'reported'
        ? 'result.md written'
        : t.status === 'pending'
          ? 'not dispatched'
          : w?.diagnosis
            ? `${w.diagnosis.verdict}: ${w.diagnosis.evidence}`.slice(0, 120)
            : (t.note ?? '')
    return `| ${ICON[t.status]} ${t.id} | ${t.title} | ${t.status} | ${t.worker ?? ''}${t.profile ? ` (${t.profile})` : ''} | ${detail.replace(/\|/g, '/')} |`
  })
  const reported = wave.tasks.filter(t => t.status === 'reported').map(t => t.id)
  const pending = wave.tasks.filter(t => t.status === 'pending').map(t => t.id)
  return [
    `[oh-my-herdr] Wave ${wave.id} of run \`${run.id}\` has settled: no worker is still busy on it.`,
    '',
    '| Task | Title | Status | Worker | Detail |',
    '|---|---|---|---|---|',
    ...rows,
    '',
    'Next:',
    ...(reported.length > 0
      ? [`- \`omh_collect\` each reported task (${reported.join(', ')}). A report is a claim: check it yourself (run the tests, read the diff).`]
      : []),
    '- For each task, `omh_status` with action `verified` (or `abandon`) and a one-line `quality` note on how good the result was.',
    ...(pending.length > 0 ? [`- Still not dispatched in this wave: ${pending.join(', ')}.`] : []),
    `- When every task in wave ${wave.id} is verified or abandoned, run its gate (“${wave.gate}”) and mark it with \`omh_status\` action \`gate\`.`,
  ].join('\n')
}

/** A run with no waves to draw: this session's own before its plan.json, or one another session leads. */
export type RunNote = {
  id: string
  goal: string
  state: OmhRunSummary['state']
  done: number
  total: number
  alerts: number
  /** This session is opening the run's worktree lead right now. */
  opening: boolean
  /** plan.md, for this session's own approved run. */
  plan: string
  lead: string | null
  live: boolean | null
  root: string | null
}

export type RunNotes = { own: RunNote | null; others: readonly RunNote[] }

const NO_NOTES: RunNotes = { own: null, others: [] }

function ownNote(n: RunNote): string {
  const head = `Run ${code(n.id)}: ${n.goal}`
  if (n.opening) return `${head}\n\nApproved by the user: its worktree lead is being opened. That lead works it, not this session.`
  if (n.state === 'draft') return `${head}\n\nDrafted, waiting for the user to approve it with /omh approve.`
  return `${head}\n\nApproved, no waves yet: this session leads it. Derive them from ${n.plan} with omh_status action "plan", then dispatch the first wave.`
}

/** Runs handed to other sessions, so this one never takes them for not started. */
function othersNote(others: readonly RunNote[]): string[] {
  if (others.length === 0) return []
  return [
    '',
    '### Led by other sessions',
    '',
    ...others.map(n => {
      const state = n.opening
        ? 'its worktree lead is being opened'
        : `${n.state === 'approved' ? 'approved, waves not derived yet' : n.state}${n.total > 0 ? ` · ${n.done}/${n.total} accepted` : ''}${n.alerts > 0 ? ` · ⚠ ${n.alerts}` : ''}`
      const lead = n.lead === null ? '' : ` · lead ${n.lead}${n.live === false && n.state !== 'finished' ? ' (gone)' : ''}`
      return `- ${code(n.id)} ${n.goal} · ${state}${lead}${n.root === null ? '' : ` · ${code(n.root)}`}`
    }),
    '',
    'These are already handed off: do not derive waves or dispatch for them here.',
  ]
}

/** What the drafting session is told once its run has a lead of its own. */
export function handedOffText(result: string): string {
  return `[oh-my-herdr] ${result}\nThe user approved this run and that lead now works it: it is handed off and under way. Do not derive its waves, dispatch for it or ask for its approval here; omh_status shows how far it is.`
}

/** The full board, for the lead (omh_status show, after a compaction) and /omh status full. */
export function statusText(run: OmhRunView | null, workers: Record<string, OmhWorker>, notes: RunNotes = NO_NOTES): string {
  const out: string[] = []
  if (run === null) {
    if (notes.own !== null) out.push(ownNote(notes.own))
    else out.push(`No run in progress${notes.others.length > 0 ? ' in this session' : ''}. Start one with /ulw <goal>, or draft a plan with omh_status action "draft".`)
  } else {
    out.push(`Run ${code(run.id)}: ${run.goal}`, '', `dir ${code(run.dir)}`)
    for (const w of run.waves) {
      const done = w.tasks.filter(t => t.status === 'verified' || t.status === 'abandoned').length
      const mark = w.gatePassed ? ' · ✅ gate passed' : w.id === run.current ? ' · ◀ current' : ''
      out.push('', `### Wave ${w.id} · ${done}/${w.tasks.length} closed${mark}`, '', `Gate: ${w.gate}`, '')
      out.push(
        table(
          ['Task', 'Status', 'Title', 'Worker', 'Note'],
          w.tasks.map(t => [`${ICON[t.status]} ${t.id}`, t.status, t.title, t.worker ? `${t.worker}${t.profile ? ` (${t.profile})` : ''}` : '', t.note ?? '']),
        ),
      )
    }
  }
  out.push(...othersNote(notes.others))
  const ws = Object.values(workers)
  if (ws.length > 0) {
    out.push('', '### Workers', '')
    out.push(
      table(
        ['Worker', 'Phase', 'Profile', 'Family', 'Where', 'Task', 'Diagnosis'],
        ws.map(w => [w.name, w.phase, w.profile, w.family, isSubagentWorker(w) ? `◆ subagent ${subagentIdOf(w)}` : `pane ${w.pane}`, w.task ?? '', w.diagnosis?.verdict ?? '']),
      ),
    )
  }
  return out.join('\n')
}

/**
 * /omh status for a person: the current wave in detail, every other wave on one line, and only the
 * workers that are busy or in trouble. The full board (run dir, profiles, panes) is `/omh status full`
 * and what the lead reads.
 */
export function statusBrief(run: OmhRunView | null, workers: Record<string, OmhWorker>, notes: RunNotes = NO_NOTES): string {
  const out: string[] = []
  if (run === null) {
    if (notes.own !== null) out.push(ownNote(notes.own))
    else out.push(`No run in progress${notes.others.length > 0 ? ' in this session' : ''}. /ulw <goal> starts one.`)
  } else {
    const all = run.waves.flatMap(w => w.tasks)
    const closed = all.filter(t => t.status === 'verified' || t.status === 'abandoned').length
    const trouble = all.filter(t => t.status === 'alert' || t.status === 'blocked').length
    const at = run.current === null ? 'done' : `W${run.current}/${run.waves.length}`
    out.push(`**${run.goal}** · ${at} · ${closed}/${all.length} closed${trouble > 0 ? ` · ⚠ ${trouble}` : ''}`, '')
    for (const w of run.waves) {
      const done = w.tasks.filter(t => t.status === 'verified' || t.status === 'abandoned').length
      if (w.id !== run.current) {
        out.push(w.gatePassed ? `- ✓ W${w.id} gate passed (${w.tasks.length} task${w.tasks.length === 1 ? '' : 's'})` : `- · W${w.id} ${done}/${w.tasks.length}`)
        continue
      }
      out.push(`- ▶ **W${w.id}** ${done}/${w.tasks.length} · gate: ${w.gate}`)
      for (const t of w.tasks) {
        const who = t.worker && (t.status === 'working' || t.status === 'blocked' || t.status === 'alert') ? ` → ${t.worker}` : ''
        out.push(`  - ${ICON[t.status]} ${t.id} ${t.title}${who}${t.note && t.status !== 'verified' ? ` · ${t.note}` : ''}`)
      }
    }
  }
  out.push(...othersNote(notes.others))
  const ws = Object.values(workers)
  const shown = ws.filter(w => w.phase !== 'idle')
  const idle = ws.length - shown.length
  if (ws.length > 0) {
    const bits = shown.map(w => `${isSubagentWorker(w) ? '◆' : ''}${w.name} ${w.diagnosis ? w.diagnosis.verdict : w.phase}`)
    if (idle > 0) bits.push(`${idle} idle`)
    out.push('', `Workers: ${bits.join(', ')}`)
  }
  return out.join('\n')
}

export type ScoutRow = { id: string; worker: string; state: string; detail: string }

/** Every scout out is back (or stuck): what the lead reads before planning on. */
export function scoutsText(rows: readonly ScoutRow[]): string {
  const reported = rows.filter(r => r.state === 'reported').map(r => r.id)
  const other = rows.filter(r => r.state !== 'reported').map(r => r.id)
  return [
    '[oh-my-herdr] Scouts are back: no scout is still busy.',
    '',
    '| Scout | Worker | State | Detail |',
    '|---|---|---|---|',
    ...rows.map(r => `| ${r.id} | ${r.worker} | ${r.state} | ${r.detail.replace(/\|/g, '/').slice(0, 120)} |`),
    '',
    'Next:',
    ...(reported.length > 0 ? [`- \`omh_collect\` each one (${reported.join(', ')}); collecting closes the scout and its worker's pane. Spot-check the file:line evidence before you rely on it.`] : []),
    ...(other.length > 0 ? [`- Without a report: ${other.join(', ')}. Dispatch it again, or \`omh_status\` action \`abandon\` with a one-line quality note.`] : []),
    '- Then keep planning: send more scouts if something is still unclear, or draft the plan (`omh_status` action `draft`, with a `name` for the work) and end your turn for the user\'s approval.',
  ].join('\n')
}

/** Which host the prompt is rendered for. The engine sets it (configHost); explicit is for tests/tools. */
export type PromptHost = ConfigHost

const ULW_HOST = {
  claudecode: { label: 'Claude Code', tools: '`mcp__oh-my-herdr__*`', subagent: 'Agent', shell: 'Bash', bg: '`Bash` with `run_in_background: true`' },
  opencode: { label: 'opencode', tools: '`omh_*`', subagent: '`subagent`', shell: 'shell', bg: 'a background `shell`' },
} as const

/** `subagents`: what the config lets the lead start through its subagent tool ([]: none; null: unknown). */
export function ulwPrompt(goal: string, subagents: string[] | null = null, host: PromptHost = configHost()): string {
  const h = ULW_HOST[host]
  const sub =
    subagents === null
      ? [`   - ${h.label} subagents: several \`Explore\` (or \`Plan\`) agents via the ${h.subagent} tool, launched in ONE message so they run at once, each owning a different area and returning file:line evidence. Best for quick look-ups; they come back within this turn.`]
      : subagents.length === 0
        ? [`   - No ${h.label} subagents: the config routes every category to external agents, so the ${h.subagent} tool is refused. Fan out with scouts only.`]
        : [`   - ${h.label} subagents via the ${h.subagent} tool, only these (type · model, as the config routes them): ${subagents.join('; ')}. Launch them in ONE message so they run at once, each owning a different area and returning file:line evidence. Best for quick look-ups; they come back within this turn.`]
  return [
    `ulw — ultrawork with oh-my-herdr. Goal: ${goal.trim() || '(ask me what the goal is)'}`,
    '',
    `Run the oh-my-herdr loop with the ${h.tools} tools:`,
    '1. Explore enough to plan, in parallel. Read the entry points yourself, and fan the rest out — this ulw is my explicit request for helpers, so use them:',
    ...sub,
    '   - herdr scouts: `omh_dispatch` with a task id `scout-<name>`, intent `explore` or `research`, before any plan exists. They run read-only on routed (cheaper) models in worker panes; best for long reads and external docs. After dispatching them END YOUR TURN: you are woken when they are all back, then `omh_collect` each.',
    '2. Intent Gate: for every task decide its intent (explore, research, implement, fix, review, plan, write) and category.',
    '3. Draft the plan in prose with `omh_status` action `draft` and a short `name` for this work, which starts its run in .omh/runs/<date>-<name>/ (goal, findings with file:line, approach, tasks with acceptance checks, risks, open questions). Summarise it for me and END YOUR TURN: I read it and approve it with /omh approve, or ask for changes (draft again without `name`).',
    '4. Once approved, derive the waves from the run\'s plan.md with `omh_status` action `plan`: waves of tasks, each task with the files it owns and a category from the config (not the intent); a gate per wave.',
    '5. Dispatch the current wave with `omh_dispatch` (intent, category, a one-line rationale, the brief). Do not wait or poll: you will be woken when the wave settles or a worker needs you.',
    `6. When woken: \`omh_collect\`, verify each result yourself, mark it \`verified\` or \`abandon\` with a one-line quality note, run the gate, mark it, then dispatch the next wave. Run test suites, builds and servers as ${h.bg}, not in a herdr pane or hc terminal: you are told when they finish, then read the output. Stop a server once you are done with it.`,
    '7. Finish with the full acceptance check, a short report, and `omh_teardown`.',
  ].join('\n')
}
