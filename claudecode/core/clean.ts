// GENERATED FILE - do not edit; source: /core/clean.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// /omh clean [run]: remove what /omh approve opened for a run that is closed by now: its lead's terminal,
// its worktree and its branch. The one place that deletes git state, and only without force: anything that
// could lose work is a reason to refuse, and git checks once more (no --force, branch -d).

import { type Answer, findRun, runIds } from './actions'
import { agentStatus, closePane } from './backend'
import { hcTerminalsIn, isHcPane } from './hc'
import { herdrPanesIn, inCheckout } from './herdr'
import { code, table } from './md'
import { config, host, isClosed, leadId, paths, readLead } from './runtime'
import { existingWorktree, linkedWorktreeOf, parsePorcelainZ } from './worktree'

type Target = {
  run: string
  path: string
  branch: string
  /** The run's lead, when its terminal is still there. */
  lead: string | null
  /** Ignored files, which go with the worktree. */
  ignored: string[]
  /** Why it cannot be removed now. */
  problem: string | null
}

const few = (names: readonly string[]): string => `${names.slice(0, 5).join(', ')}${names.length > 5 ? `, … (${names.length} in all)` : ''}`

/** The worktree /omh approve made for `run` (on branch omh/<run>), or null. A checkout the user made is never one. */
async function worktreeOf(run: string): Promise<{ path: string; branch: string } | null> {
  const $ = host()
  const root = paths().root
  const branch = `omh/${run}`
  const lead = await readLead(run)
  const linked = lead?.root ? await linkedWorktreeOf($, root, lead.root) : null
  if (linked !== null && linked.branch === branch) return { path: linked.path, branch }
  return existingWorktree($, { root, directory: (await config()).worktree.directory, run })
}

async function inspect(run: string): Promise<Target | null> {
  const $ = host()
  const root = paths().root
  const wt = await worktreeOf(run)
  if (wt === null) return null
  const target: Target = { run, ...wt, lead: null, ignored: [], problem: null }
  const no = (problem: string): Target => ({ ...target, problem })

  if (!(await isClosed(run))) return no(`the run is not closed; close it first with /omh close ${run}`)
  const pane = (await readLead(run))?.pane ?? null
  if (inCheckout(root, wt.path) || (pane !== null && pane === leadId())) return no('this session is in that worktree; run it from another checkout')

  try {
    // Untracked and ignored files are asked for by name: the user's git config may hide them.
    const res = await $.process.run(['git', '-C', wt.path, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored'], { timeoutMs: 30_000 })
    if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `git exited ${res.exitCode}`)
    const { tracked, untracked } = parsePorcelainZ(res.stdout)
    if (tracked.length + untracked.length > 0) return no(`uncommitted files: ${few([...tracked, ...untracked])}`)
    target.ignored = res.stdout.split('\0').filter(l => l.startsWith('!! ')).map(l => l.slice(3))
  } catch (err) {
    return no(`cannot read its git status: ${(err as Error).message}`)
  }

  const merged = await $.process.run(['git', '-C', root, 'merge-base', '--is-ancestor', `refs/heads/${wt.branch}`, 'HEAD'], { timeoutMs: 15_000 })
  if (merged.exitCode === 1) return no(`${wt.branch} has commits that are not in the branch checked out at ${root}`)
  if (merged.exitCode !== 0) return no(`cannot compare ${wt.branch}: ${merged.stderr.trim() || `git exited ${merged.exitCode}`}`)

  // Ask only the backends in use: the lead's and this session's.
  let panes: string[]
  try {
    const known = [pane, leadId()].filter((p): p is string => p !== null)
    panes = [
      ...(known.some(isHcPane) ? await hcTerminalsIn($, wt.path) : []),
      ...(known.some(p => !isHcPane(p)) ? await herdrPanesIn($, wt.path) : []),
    ]
  } catch (err) {
    return no(`cannot tell which terminals are open in it: ${(err as Error).message}`)
  }
  // The recorded lead counts only while its terminal is in the worktree: an address can be used again.
  if (pane !== null && panes.includes(pane)) {
    target.lead = pane
    const status = await agentStatus($, pane).catch(() => 'unknown')
    if (status === 'working' || status === 'blocked') return no(`its lead ${pane} is ${status}`)
  }
  const others = panes.filter(p => p !== pane)
  if (others.length > 0) return no(`other terminals are open in it: ${few(others)}`)
  return target
}

/** /omh clean: closed runs that still have a worktree. /omh clean <run>: remove its lead, worktree and branch. */
export async function cleanRun(runId?: string): Promise<Answer> {
  const $ = host()
  const p = paths()
  if (runId === undefined || runId.trim() === '') return listCleanable()

  const run = await findRun($, p, runId.trim())
  if (run === null) return { ok: false, text: `no run '${runId.trim()}' to clean` }
  const target = await inspect(run)
  if (target === null) return { ok: false, text: `run ${run} has no worktree of its own; nothing to clean` }
  if (target.problem !== null) return { ok: false, text: `did not clean ${run}: ${target.problem}. Nothing was changed.` }

  const done: string[] = []
  const stopped = (what: string, why: string): Answer => ({ ok: false, text: [...done, `${what}: ${why}`].join('\n') })
  const git = (args: string[], timeoutMs: number) =>
    $.process.run(['git', '-C', p.root, ...args], { timeoutMs }).then(
      r => (r.exitCode === 0 ? null : r.stderr.trim() || `git exited ${r.exitCode}`),
      (err: Error) => err.message,
    )

  if (target.lead !== null) {
    try {
      await closePane($, target.lead)
    } catch (err) {
      return stopped(`could not close lead ${target.lead}; the worktree is kept`, (err as Error).message)
    }
    done.push(`closed lead ${target.lead}`)
  }
  const kept = await git(['worktree', 'remove', target.path], 600_000)
  if (kept !== null) return stopped(`could not remove worktree ${target.path}`, kept)
  done.push(`removed worktree ${target.path}${target.ignored.length > 0 ? ` (with ignored files: ${few(target.ignored)})` : ''}`)
  const left = await git(['branch', '-d', target.branch], 15_000)
  if (left !== null) return stopped(`could not delete branch ${target.branch}`, left)
  done.push(`deleted branch ${target.branch}`, `run ${run} cleaned; its files stay in ${p.run(run)}.`)
  return { ok: true, text: done.join('\n') }
}

async function listCleanable(): Promise<Answer> {
  const rows: string[][] = []
  for (const run of await runIds(host(), paths())) {
    const t = (await isClosed(run)) ? await inspect(run) : null
    if (t !== null) rows.push([code(run), code(t.path), t.lead ?? '–', t.problem ?? 'yes', t.ignored.length > 0 ? few(t.ignored) : '–'])
  }
  if (rows.length === 0) return { ok: true, text: 'nothing to clean: no closed run has a worktree left' }
  return { ok: true, text: `${table(['run', 'worktree', 'lead', 'can be cleaned', 'ignored files in it'], rows)}\n\n\`/omh clean <run>\` closes the lead and deletes the worktree, ignored files included, and its branch.` }
}
