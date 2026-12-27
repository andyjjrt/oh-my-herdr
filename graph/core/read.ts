// Reads a run from .omh/ with one shell script, so a view can read a project on another machine in
// one round trip and nothing has to be installed there but sh, git and awk. Read-only.

import type { DispatchFile, WorkerFile } from '../../core/files'
import { DONE, type OmhStatusFile, parsePlan, type PlanTask, runView, TASK_ID } from '../../core/plan'
import type { OmhRunView } from '../../core/types'

/** Runs `sh -c <script> sh <args…>` where the project is; its stdout. */
export type Shell = (script: string, args: string[]) => Promise<string>

// $1: a directory in the project; $2: the run to read, or empty for the list of runs alone.
// Output: parts that start with a line `<RS><name>`. RS (0x1e) cannot occur inside JSON text.
// .omh is found by the rule in docs/external-contract.md.
export const SCRIPT = String.raw`
cd "$1" 2>/dev/null || exit 0
top=$(git rev-parse --show-toplevel 2>/dev/null) || top=$PWD
omh=$OMH_DIR
if [ -z "$omh" ]; then
  common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && omh=$(dirname "$common")/.omh || omh=$PWD/.omh
fi
printf '\036root\n%s\n' "$top"
cd "$omh" 2>/dev/null || exit 0
printf '\036runs\n'
ls -t runs/*/plan.json 2>/dev/null | while IFS= read -r p; do
  d=$(dirname "$p"); ended=0
  if [ -e "$d/finished.json" ] || [ -e "$d/closed.json" ]; then ended=1; fi
  printf '%s %s\n' "$ended" "$(basename "$d")"
done
run=$2
set --
for f in runs/*/lead.json; do [ -s "$f" ] && set -- "$@" "$f"; done
for d in runs/*; do
  if [ -e "$d/finished.json" ] || [ -e "$d/closed.json" ]; then continue; fi
  for f in "$d/plan.json" "$d/gates.json"; do [ -s "$f" ] && set -- "$@" "$f"; done
done
if [ -n "$run" ]; then
  printf '\036results\n'
  for f in "runs/$run"/*/result.md; do [ -s "$f" ] && basename "$(dirname "$f")"; done
  for f in status.json agents/*.json "runs/$run/plan.json" "runs/$run/status.json" "runs/$run/gates.json" \
    "runs/$run"/*/dispatch.json "runs/$run"/*/verified.json "runs/$run"/*/abandoned.json; do
    [ -s "$f" ] && set -- "$@" "$f"
  done
fi
[ $# -gt 0 ] && LC_ALL=C awk 'FNR == 1 { printf "\036%s\n", FILENAME } { print }' "$@"
exit 0
`

export type TaskInfo = PlanTask & {
  /** The worker's pane address (w1:p2, hc:t7) while it holds the task. */
  pane: string | null
  dispatchedAt: number | null
  closedAt: number | null
  retries: number
  quality: string | null
}
export type LoadedRun = { view: OmhRunView; tasks: Map<string, TaskInfo> }

export type Parts = ReadonlyMap<string, string>

export function parseParts(out: string): Map<string, string> {
  const parts = new Map<string, string>()
  for (const part of out.split('\x1e').slice(1)) {
    const nl = part.indexOf('\n')
    parts.set(nl < 0 ? part : part.slice(0, nl), nl < 0 ? '' : part.slice(nl + 1).trimEnd())
  }
  return parts
}

function json<T>(parts: Parts, name: string): T | null {
  try {
    const v = JSON.parse(parts.get(name) ?? '')
    return v !== null && typeof v === 'object' ? (v as T) : null
  } catch {
    return null
  }
}

/** Runs with a plan.json: the open one led in this checkout first, then other open ones, then finished or closed; newest first. */
export function runIds(parts: Parts): string[] {
  const root = parts.get('root')
  // As /omh runs has it: with every gate passed a run is finished, also one from before finished.json.
  const passed = (id: string) => {
    const waves = json<{ waves?: { id: number }[] }>(parts, `runs/${id}/plan.json`)?.waves
    const gates = json<{ passed?: number[] }>(parts, `runs/${id}/gates.json`)?.passed
    return Array.isArray(waves) && Array.isArray(gates) && waves.length > 0 && waves.every(w => gates.includes(w?.id))
  }
  const rank = (ended: boolean, id: string) => (ended || passed(id) ? 2 : json<{ root?: string }>(parts, `runs/${id}/lead.json`)?.root === root ? 0 : 1)
  return (parts.get('runs') ?? '')
    .split('\n')
    .filter(Boolean)
    .map(l => ({ id: l.slice(2), rank: rank(l[0] === '1', l.slice(2)) }))
    .sort((a, b) => a.rank - b.rank) // stable: the list is newest first already
    .map(r => r.id)
}

export function parseRun(parts: Parts, id: string): LoadedRun | { error: string } {
  const dir = `runs/${id}`
  const raw = json<{ waves?: { tasks?: { category?: string }[] }[] }>(parts, `${dir}/plan.json`)
  if (raw === null) return { error: `cannot read ${dir}/plan.json` }
  // Categories come from the lead's config, which it has checked already: accept what the plan names.
  const waves = Array.isArray(raw.waves) ? raw.waves : []
  const parsed = parsePlan(raw, waves.flatMap(w => (Array.isArray(w?.tasks) ? w.tasks.map(t => t?.category ?? '') : [])))
  if ('errors' in parsed) return { error: `plan.json: ${parsed.errors.join('; ')}` }

  const agents: WorkerFile[] = []
  for (const name of parts.keys()) {
    const w = name.startsWith('agents/') ? json<WorkerFile>(parts, name) : null
    if (w?.run === id && w.task) agents.push(w)
  }
  // What only the lead knows (blocked, stalled, …) is in its status file: the run's own when it is bound, else the summary.
  const live = [json<OmhStatusFile>(parts, `${dir}/status.json`), json<OmhStatusFile>(parts, 'status.json')].find(s => s?.run === id && Array.isArray(s.tasks))?.tasks ?? []
  const passed = json<{ passed?: number[] }>(parts, `${dir}/gates.json`)?.passed
  const results = new Set((parts.get('results') ?? '').split('\n'))
  const plan = new Map(parsed.plan.waves.flatMap(w => w.tasks).map(t => [t.id, t]))

  type Closing = { at?: number; quality?: string }
  const tasks = new Map<string, TaskInfo>()
  const view = runView(id, dir, parsed.plan, new Set(Array.isArray(passed) ? passed : []), tid => {
    const dispatch = json<DispatchFile>(parts, `${dir}/${tid}/dispatch.json`)
    const verified = json<Closing>(parts, `${dir}/${tid}/verified.json`)
    const abandoned = json<Closing>(parts, `${dir}/${tid}/abandoned.json`)
    const closing = verified ?? abandoned
    const holder = agents.find(w => w.task === tid)
    const hasResult = results.has(tid)
    tasks.set(tid, {
      ...plan.get(tid)!,
      pane: closing ? null : (holder?.pane ?? null),
      dispatchedAt: dispatch?.dispatchedAt ?? null,
      closedAt: closing?.at ?? null,
      retries: dispatch?.retries ?? 0,
      quality: closing?.quality ?? null,
    })
    return {
      dispatched: dispatch !== null,
      hasResult,
      verified: verified !== null,
      abandoned: abandoned !== null,
      worker: holder?.name ?? dispatch?.worker ?? null,
      profile: dispatch?.profile ?? null,
      phase: holder && !hasResult && !dispatch?.outcome ? 'running' : null,
      note: null,
    }
  })
  for (const t of view.waves.flatMap(w => w.tasks)) {
    const l = live.find(x => x.id === t.id)
    if (l === undefined || DONE.has(t.status)) continue
    t.status = l.status
    t.note = l.note
  }
  return { view, tasks }
}

export async function readParts(shell: Shell, cwd: string, run: string | null): Promise<Map<string, string>> {
  return parseParts(await shell(SCRIPT, [cwd, run !== null && TASK_ID.test(run) ? run : '']))
}
