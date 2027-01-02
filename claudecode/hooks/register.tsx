// oh-my-herdr: wiring only. Each hook hands off to core; outside herdr, or inside a worker
// pane (OMH_ROLE=worker), every hook passes straight through.

import type { EngineInterface, Register } from 'claude-code'

import { approveRun, check, closeRun, closeTask, collect, dispatch, draftPlan, extendTask, finishRun, listRuns, parseApproveArgs, passGate, planFile, pollApprovals, quotaReport, recheckTask, spawn, status, teardown, writePlan, type Answer } from '../core/actions'
import { cleanRun } from '../core/clean'
import { notify as herdrNotify } from '../core/herdr'
import { sanitizeInline } from '../core/review'
import { refreshUnreadReviews, reviewNotice, type ReviewAnswer } from '../core/review-run'
import { reviewCommand } from '../core/review-talk'
import { parseDraftEdits } from '../core/plan'
import { BOARD_ID, boardView } from './lib/board'
import { bind, leadTurn, readEnv } from './lib/engine'
import { Paths } from '../core/files'
import { ownerOf, relativeTo } from '../core/guards'
import { agentCallRule, kindText, routedSubagents } from '../core/config'
import { loadPlan, dropLostBinding, otherLiveLead, writeLeadFile, config, flushWake, host, onSubagentEnd, optionsOf, reconcile, refreshOverview, refreshQuota, refreshRun, rt, workers } from '../core/runtime'
import type { Engine, Options } from '../core/host'
import { subagentIdOf } from '../core/subagent'
import { backgroundIdOf, leftoverShells, leftoverText, selfMatchingPgrep, selfMatchText, ShellLedger, wrapsCommand } from '../core/shells'
import { ACTIVE } from '../core/settle'
import { handedOffText, statusText, ulwPrompt } from '../core/text'
import { progressPanel, statusTail } from './lib/statusbar'
import { compactCall, compactResult, OMH_TOOL, resultText } from './lib/toolrow'
import { drawMarkdown, looksLikeMarkdown, splitCollected } from './lib/prismantis'
import type { OmhBoundRun } from '../core/types'

// The board and plan panes only; their values are read through the Engine facade in the handlers
// below (and statusbar.tsx keeps its own atom ref for the drawing subscription).

/** /omh plan's pane beside the lead: plan.md drawn by prismantis when it is installed, as plain text otherwise. */
const PLAN_ID = 'omh-plan'

const TOOLS = [
  {
    name: 'omh_dispatch',
    description: [
      'Send one task of the current plan to a worker agent (a herdr pane, a herdr-core terminal or a subagent), and return at once.',
      'Intent Gate: decide the task\'s intent and category first and say why in `rationale`. The worker\'s agent and model are chosen from the category by the config and current quota; leave `worker` and `profile` out unless the user asked for one.',
      'Never wait or poll after dispatching: you are woken with a results table when the wave settles, or at once when a worker is blocked, stalled or dies (with a diagnosis).',
      'Scouts: a task id `scout-<name>` with intent explore or research needs no plan — use them while exploring before plan.md, several at once, for long reads or external docs on cheaper models. They are read-only, have no wave or gate, and you are woken once all scouts are back; omh_collect closes each.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task id from plan.json, or `scout-<name>` for a read-only scout before/beside the plan' },
        intent: { type: 'string', enum: ['explore', 'research', 'implement', 'fix', 'review', 'plan', 'write'] },
        category: { type: 'string', description: 'Routing category (defaults to the plan\'s; for a scout, explore — or librarian for research)' },
        rationale: { type: 'string', description: 'One line: why this intent and category fit' },
        brief: { type: 'string', description: 'Markdown brief: goal, context, constraints, acceptance checks. The files the task owns and the reporting contract are appended for you.' },
        worker: { type: 'string', description: 'Reuse this free worker by name (optional)' },
        profile: { type: 'string', description: 'Force a profile (optional; recorded as an override)' },
        reviews: { type: 'string', description: 'For a review: the task id under review, so the reviewer comes from another model family' },
        cwd: { type: 'string', description: 'Working directory for a newly started worker (default: project root)' },
      },
      required: ['task', 'intent', 'rationale', 'brief'],
    },
  },
  {
    name: 'omh_status',
    description: [
      'The run\'s plan and progress. action "show": waves, tasks, workers. "draft": write the plan in prose (goal, findings with file:line, approach, tasks with acceptance checks, risks, open questions) as the run\'s draft.md; give "name" to start a run for new work (.omh/runs/<date>-<name>/), leave it out to revise the current run\'s plan. To revise, prefer "edits" (old_text → new_text replacements in the current draft) over resending the whole plan. Then summarise it for the user and end your turn — /omh approve makes it the run\'s plan.md.',
      '"plan": only after plan.md is approved, save the current run\'s plan.json derived from it (goal; waves with id, gate and tasks; each task id, title, intent, category, owns[], deps[]); tasks in one wave must not own the same files, and category is a routing name from the config, not the intent. A rejected plan can be fixed and sent again; a different plan.md needs a new draft and approval.',
      '"verified" / "abandon": close a task with a one-line `quality` note on how good the result was ("abandon" also closes a scout that brought nothing back). "gate": mark a wave\'s gate passed once all its tasks are closed; the next wave cannot be dispatched before that.',
      '"finish": after the last gate has passed, record the run as finished; the user then closes it with /omh close (nothing is merged or removed).',
      '"recheck": re-read the live status of the worker holding `task` and correct its phase, when an alert (stalled, idle without result) looks wrong because the worker is in fact working or has reported. "extend": push the next overtime check out when a long-running worker is fine (task; optional minutes, default one more limit).',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'draft', 'plan', 'verified', 'abandon', 'gate', 'recheck', 'extend', 'finish'] },
        minutes: { type: 'number', description: 'For "extend": minutes to wait before the next overtime check (default: one more limit)' },
        markdown: { type: 'string', description: 'For "draft": the whole plan, as markdown. To revise the current run\'s draft, give "edits" instead.' },
        edits: {
          type: 'array',
          description: 'For "draft", instead of "markdown": replacements applied in order to the current run\'s draft.md (its plan.md if there is no draft). Each old_text must occur exactly once; if any edit fails, nothing is written.',
          items: {
            type: 'object',
            properties: { old_text: { type: 'string' }, new_text: { type: 'string', description: 'Empty deletes old_text' } },
            required: ['old_text', 'new_text'],
          },
        },
        name: { type: 'string', description: 'For "draft": a short slug naming new work, which starts a new run (.omh/runs/<date>-<name>/). Leave it out to revise the current run\'s plan.' },
        plan: { type: 'object', description: 'For "plan": { goal, waves: [{ id, gate, tasks: [{ id, title, intent, category, owns, deps }] }] }' },
        task: { type: 'string' },
        quality: { type: 'string', description: 'For "verified"/"abandon": one sentence on the result\'s quality' },
        wave: { type: 'number', description: 'For "gate"' },
        note: { type: 'string', description: 'For "gate": how it was checked' },
      },
      required: ['action'],
    },
  },
  {
    name: 'omh_collect',
    description: 'Read a task\'s result.md. It is the worker\'s claim: verify it yourself before marking the task verified. For a scout (`scout-*`), collecting also closes it and its worker\'s pane.',
    inputSchema: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
  },
  {
    name: 'omh_spawn',
    description: 'Start a worker ahead of time (optional: omh_dispatch starts one when needed). Picks the profile from the category, skipping providers out of quota.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '[a-z][a-z0-9_-]{0,31}' },
        category: { type: 'string' },
        profile: { type: 'string' },
        avoid_families: { type: 'array', items: { type: 'string' } },
      },
      required: ['name'],
    },
  },
  {
    name: 'omh_teardown',
    description: 'Close worker panes and stop watching them (all workers when none are named). Never closes your own pane.',
    inputSchema: { type: 'object', properties: { workers: { type: 'array', items: { type: 'string' } } } },
  },
] as const

type Args = Record<string, unknown>
const s = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

async function serve(name: string, a: Args): Promise<Answer> {
  switch (name) {
    case 'omh_dispatch':
      return dispatch({
        task: s(a.task) ?? '',
        intent: s(a.intent) ?? '',
        rationale: s(a.rationale) ?? '',
        brief: s(a.brief) ?? '',
        ...(s(a.category) && { category: s(a.category)! }),
        ...(s(a.worker) && { worker: s(a.worker)! }),
        ...(s(a.profile) && { profile: s(a.profile)! }),
        ...(s(a.reviews) && { reviews: s(a.reviews)! }),
        ...(s(a.cwd) && { cwd: s(a.cwd)! }),
      })
    case 'omh_status':
      switch (a.action) {
        case 'draft':
          return draftPlan(typeof a.markdown === 'string' ? a.markdown : '', s(a.name), a.edits === undefined ? undefined : parseDraftEdits(a.edits))
        case 'plan':
          return writePlan(a.plan)
        case 'verified':
          return closeTask(s(a.task) ?? '', s(a.quality) ?? '', 'verified')
        case 'abandon':
          return closeTask(s(a.task) ?? '', s(a.quality) ?? '', 'abandoned')
        case 'recheck':
          return recheckTask(s(a.task) ?? '')
        case 'extend':
          return extendTask(s(a.task) ?? '', typeof a.minutes === 'number' ? a.minutes : undefined)
        case 'finish':
          return finishRun()
        case 'gate':
          return typeof a.wave === 'number' ? passGate(a.wave, s(a.note)) : { ok: false, text: 'gate needs "wave"' }
        default:
          return status()
      }
    case 'omh_collect':
      return collect(s(a.task) ?? '')
    case 'omh_spawn': {
      const r = await spawn({
        name: s(a.name) ?? '',
        ...(s(a.category) && { category: s(a.category)! }),
        ...(s(a.profile) && { profile: s(a.profile)! }),
        avoidFamilies: Array.isArray(a.avoid_families) ? a.avoid_families.filter((x): x is string => typeof x === 'string') : [],
      })
      if ('text' in r) return r
      return { ok: true, text: [`started ${r.worker.name} in pane ${r.worker.pane} [${r.worker.profile}, ${r.worker.family}]`, ...r.warnings.map(w => `note: ${w}`)].join('\n') }
    }
    case 'omh_teardown':
      return teardown(Array.isArray(a.workers) ? a.workers.filter((x): x is string => typeof x === 'string') : undefined)
  }
  return { ok: false, text: `unknown tool ${name}` }
}

/**
 * Outside herdr and herdr-core (a herdr pane, or an hc terminal such as a Herdr app pane), or inside
 * a worker this mod started, the mod does nothing.
 */
const isDormant = (env: Awaited<ReturnType<typeof readEnv>>) => (env.HERDR_ENV !== '1' && !env.HC_TERMINAL_ID) || env.OMH_ROLE === 'worker'

async function boot($: EngineInterface, cwd: string, options: Options): Promise<boolean> {
  const env = await readEnv($)
  if (isDormant(env)) {
    rt.$ = null
    return false
  }
  const engine = bind($, env, options)
  rt.$ = engine
  rt.options = engine.options
  const git = async (args: string[], at: string): Promise<string> => {
    const r = await engine.process.run(['git', ...args], { cwd: at }).catch(() => null)
    return r !== null && r.exitCode === 0 ? r.stdout.trim() : ''
  }
  const toplevel = await git(['rev-parse', '--show-toplevel'], cwd)
  const root = toplevel || cwd
  // The common dir of a linked worktree is <main>/.git: its parent is the main checkout, where the
  // central .omh lives. In a bare repository or outside git, this checkout stands in for it.
  const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root)).replace(/\/+$/, '')
  const main = common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : root
  // .omh is central (the main checkout's) unless OMH_DIR names another; root stays this checkout's.
  const omh = env.OMH_DIR || `${main}/.omh`
  // A lead started with OMH_RUN is that run's lead; a reload keeps a binding made by /omh approve.
  // The stored state is OmhBoundRun | { run: null } | null: { run: null } means "explicitly unbound"
  // (set by unbindRun), which OMH_RUN must not override on a hot reload; null means never set.
  // A stored run that was closed meanwhile (from another session) is not this session's run any more.
  type Stored = OmhBoundRun | { run: null } | null
  const stored = (await engine.state.bound.get()) as Stored | undefined
  const fromEnv = env.OMH_RUN?.trim() || null
  const seeded = stored == null && fromEnv !== null && !(await engine.fs.exists(`${omh}/runs/${fromEnv}/closed.json`)) ? fromEnv : null
  const keptRun = stored != null && stored.run !== null && !(await engine.fs.exists(`${omh}/runs/${stored.run}/closed.json`)) ? stored.run : null
  const bound: OmhBoundRun | null = seeded !== null ? { run: seeded, root } : keptRun !== null ? { run: keptRun, root } : null
  rt.paths = new Paths(root, omh, bound?.run ?? null)
  if (seeded !== null) await engine.state.bound.set(() => ({ run: seeded, root }))
  else if (stored != null && stored.run !== null && keptRun === null) await engine.state.bound.set(() => ({ run: null }))
  rt.watchPy = `${engine.plugin.root}/skills/oh-my-herdr/scripts/omh-watch.py`
  rt.selfPane = env.HERDR_PANE_ID ?? null
  rt.selfTerminal = env.HC_TERMINAL_ID ?? null
  // A binding kept over a reload (or seeded) is written to lead.json again: the pane or root may be new. One another live session
  // took over meanwhile (/omh approve <run> force) is dropped instead.
  const own = seeded ?? keptRun
  if (own !== null) {
    if (keptRun !== null && seeded === null && (await otherLiveLead(keptRun)) !== null) {
      rt.paths = new Paths(root, omh)
      await engine.state.bound.set(() => ({ run: null }))
    } else await writeLeadFile(own, root)
  }
  await config().catch(() => undefined)
  return true
}

/** Submitting from inside a command's own dispatch is refused: do it once that is done. */
function wakeLead($: EngineInterface, engine: Engine, text: string): void {
  engine.clock.after(0, () => {
    engine.prompt.submit({ text, asUser: true }).catch(err => $.ui.toast(`oh-my-herdr: could not wake the lead: ${(err as Error).message}`))
  })
}

export const register: Register = (on, options) => {
  const opts = optionsOf(options)
  rt.options = opts
  const live = () => rt.$ !== null

  on('session.start', async ($, e, next) => {
    if (!(await boot($, e.cwd, opts))) return next(e)
    const engine = rt.$!
    await Promise.all([
      ...TOOLS.map(t => $.tool.register({ name: t.name, description: t.description, inputSchema: t.inputSchema as unknown as Record<string, unknown>, isDeferred: false }).catch(() => undefined)),
      $.command.register({ name: 'ulw', description: 'oh-my-herdr: ultrawork — plan, fan out to worker agents, verify', argumentHint: '<goal>' }).catch(() => undefined),
      $.command.register({ name: 'omh', description: 'oh-my-herdr: status | plan | approve | review | runs | close | clean | quota | check | board | teardown', argumentHint: 'status [full]|plan|approve [run] [here] [force]|review [<url|number> [again]]|runs|close [run] [force]|clean [run]|quota|check|board|teardown', immediate: true }).catch(() => undefined),
    ])
    // Reattaching watchers reads herdr and the disk: keep it out of the session's start.
    engine.clock.after(0, () => {
      void (async () => {
        await reconcile()
        await refreshRun()
        await refreshUnreadReviews()
        await flushWake()
        await refreshQuota()
      })().catch(err => engine.ui.log(`oh-my-herdr: start failed: ${(err as Error).message}`))
    })
    // Approvals dropped as files in .omh/approvals: this session's own run is re-approved; a run nobody leads is approved, unbound.
    engine.clock.every(7_000, () => {
      void (async () => {
        await dropLostBinding() // a run closed or taken over from another session
        for (const d of await pollApprovals()) {
          $.ui.log(`oh-my-herdr: ${d.text}`)
          if (d.wake !== undefined) wakeLead($, engine, d.wake)
        }
        await refreshOverview() // the status line reads its atom, so a change redraws it
        await refreshUnreadReviews() // another session may have finished or opened one
      })().catch(() => undefined)
    })
    engine.clock.every(120_000, () => {
      void (async () => {
        if ((await engine.state.run.get()) !== null) await refreshQuota()
      })().catch(() => undefined)
    })
    return next(e)
  })

  // ---------------------------------------------------------------- tools

  on(
    'tool.call',
    { tool: /^mcp__oh-my-herdr__omh_(dispatch|status|collect|spawn|teardown)$/ },
    async ($, e, next) => {
      if (!live()) return next(e)
      const { tool, tool_use_id: _id, ...args } = e as unknown as Args & { tool: string }
      const name = tool.replace(/^mcp__oh-my-herdr__/, '')
      try {
        const answer = await serve(name, args)
        // A new draft redraws an open plan pane.
        if (answer.ok && name === 'omh_status' && (args as { action?: unknown }).action === 'draft') $.ui.invalidate('ui.render')
        return { result: answer.ok ? answer.text : `ERROR: ${answer.text}` }
      } catch (err) {
        return { result: `ERROR: ${name} failed: ${(err as Error).message}` }
      }
    },
  ).catch(($, e, next) => (next.called ? next(e) : { deny: 'oh-my-herdr: the tool handler failed; see the debug log' }))

  // ---------------------------------------------------------------- commands

  on('command.run', { command: 'ulw' }, async ($, e, next) => {
    if (!live()) return next(e)
    const cfg = await config().catch(() => null)
    const text = ulwPrompt(e.args, cfg === null ? null : routedSubagents(cfg).map(kindText))
    const engine = host()
    // Submitting from inside the command's own dispatch is refused; do it once the command is done.
    engine.clock.after(0, () => {
      engine.prompt.submit({ text, asUser: true }).catch(err => $.ui.toast(`oh-my-herdr: /ulw could not start: ${(err as Error).message}`))
    })
    return { text: `ultrawork: ${e.args.trim() || '(no goal given)'}` }
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'omh' }, async ($, e, next) => {
    if (!live()) return next(e)
    const sub = e.args.trim().split(/\s+/)[0] || 'status'
    switch (sub) {
      case 'status':
        return { text: (await status(e.args.trim().split(/\s+/)[1] === 'full' ? 'full' : 'brief')).text }
      case 'quota':
        return { text: (await quotaReport()).text }
      case 'check':
        return { text: (await check()).text }
      case 'teardown':
        return { text: (await teardown(undefined)).text }
      case 'approve': {
        const { run, here, force } = parseApproveArgs(e.args.trim().split(/\s+/).slice(1))
        const answer = await approveRun(run, { here, force })
        if (answer.background) {
          const notify = (msg: string) => {
            $.ui.toast(msg)
            $.ui.log(`oh-my-herdr: ${msg}`)
          }
          void answer
            .background(notify)
            .catch((err): Answer => ({ ok: false, text: `approve failed: ${(err as Error).message}` }))
            .then(async res => {
              notify(res.text)
              // The model hears neither the toast nor the log: without this row it takes the run for not handed off.
              const text = res.ok ? handedOffText(res.text) : `[oh-my-herdr] ${res.text}`
              await host().session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
            })
            .catch(() => undefined)
        } else if (answer.ok && answer.wake !== undefined) {
          // The lead ended its turn to wait for this: wake it to split the plan into waves.
          wakeLead($, host(), answer.wake)
        }
        return { text: answer.text }
      }
      case 'review': {
        const answer = await reviewCommand(e.args.trim().split(/\s+/).slice(1))
        if (answer.background) {
          const isReview = answer.kind === 'review'
          const progress = (msg: string) => {
            const first = sanitizeInline(msg.split('\n')[0] ?? msg, 140)
            if (first) $.ui.toast(first)
            $.ui.log(`oh-my-herdr: ${msg}`)
          }
          void answer
            .background(progress)
            .catch((err): ReviewAnswer => ({ ok: false, text: `review failed: ${(err as Error).message}` }))
            .then(async res => {
              if (isReview) {
                const line = reviewNotice(res)
                $.ui.toast(line)
                $.ui.log(`oh-my-herdr: ${res.ok ? line : res.text}`)
                const engine = host()
                if (engine.options.notifyHuman) {
                  await herdrNotify(engine, 'oh-my-herdr', line, res.ok ? 'done' : 'request').catch(() => undefined)
                }
              } else {
                const first = sanitizeInline(res.text.split('\n')[0] ?? res.text, 140)
                if (first) $.ui.toast(first)
                $.ui.log(`oh-my-herdr: ${res.text}`)
              }
            })
            .catch(() => undefined)
        }
        return { text: answer.text }
      }
      case 'runs':
        return { text: (await listRuns()).text }
      case 'close': {
        const words = e.args.trim().split(/\s+/).slice(1)
        const force = words.includes('force') || words.includes('--force')
        return { text: (await closeRun(words.find(w => w !== 'force' && w !== '--force'), force)).text }
      }
      case 'clean':
        return { text: (await cleanRun(e.args.trim().split(/\s+/)[1])).text }
      case 'plan': {
        if ((await $.ui.panes()).some((p: { id: string }) => p.id === PLAN_ID)) {
          await $.ui.close({ id: PLAN_ID })
          return { text: 'plan preview closed' }
        }
        const file = await planFile()
        if (file === null) return { text: 'no plan.md yet; the lead writes it with omh_status action "draft"' }
        const r = await $.ui.open({ id: PLAN_ID, title: 'plan.md' })
        return { text: r.isPlaced ? `plan preview opened (${file}); /omh plan again closes it` : `plan preview will show when there is room${'reason' in r && r.reason ? ` (${r.reason})` : ''}` }
      }
      case 'board': {
        const isOpen = (await $.ui.panes()).some((p: { id: string }) => p.id === BOARD_ID)
        if (isOpen) {
          await $.ui.close({ id: BOARD_ID })
          return { text: 'board closed' }
        }
        const r = await $.ui.open({ id: BOARD_ID, title: 'oh-my-herdr' })
        return { text: r.isPlaced ? 'board opened' : `board will show when there is room${'reason' in r && r.reason ? ` (${r.reason})` : ''}` }
      }
      default:
        return { text: 'usage: /omh status [full] | plan | approve [run] [here] [force] | review [<url|number> [again]] | runs | close [run] [force] | clean [run] | quota | check | board | teardown' }
    }
  }).catch(() => ({ text: 'oh-my-herdr: the command failed; see the debug log' }))

  // ---------------------------------------------------------------- drawing

  on('ui.render', { component: 'Pane', requestId: BOARD_ID }, async ($, e) => {
    const el = $.ui.resolve(e) as never
    const engine = host()
    return boardView(el, await engine.state.run.get(), await engine.state.workers.get(), await engine.state.quota.get(), (e.viewport?.rows ?? 30) - 2) as never
  })

  // plan.md, read fresh on every draw: drawn by prismantis, or as plain text without it.
  on('ui.render', { component: 'Pane', requestId: PLAN_ID }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e) as { Box: any; Text: any }
    const file = await planFile()
    const text = file === null ? null : await host().fs.read(file).catch(() => null)
    if (file === null || text === null) return (<Text dimColor>No plan.md yet. The lead writes it with omh_status action "draft".</Text>) as never
    const drawn = await drawMarkdown($ as never, e.surface, text, e.props.bodyColumns)
    return (
      <Box flexDirection="column">
        <Text dimColor wrap="truncate-end">{file}</Text>
        {(drawn ?? <Text>{text}</Text>) as never}
      </Box>
    ) as never
  })

  // One line per omh_* call and the first line of its result, unless `verbose` is on or the view
  // is expanded (ctrl+o, --verbose).
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (rt.options.verbose || e.props.isExpanded === true || !OMH_TOOL.test(e.props.tool)) return next(e)
    return compactCall($.ui.resolve(e) as never, e.props) as never
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (!OMH_TOOL.test(e.props.tool)) return next(e)
    if (!rt.options.verbose && e.props.isExpanded !== true) return compactResult($.ui.resolve(e) as never, e.props) as never
    // Shown in full: a worker's report (omh_collect) or a result with tables drawn by prismantis.
    if (e.props.isErrored) return next(e)
    const text = resultText(e.props.output)
    const columns = (e.viewport?.columns ?? 80) - 6
    const { Box, Text } = $.ui.resolve(e) as { Box: any; Text: any }
    const parts = splitCollected(text)
    if (parts !== null) {
      const drawn = await drawMarkdown($ as never, e.surface, parts.body, columns)
      if (drawn === null) return next(e)
      return (
        <Box flexDirection="column" paddingLeft={5}>
          <Text dimColor>{parts.header}</Text>
          {drawn as never}
          {parts.footer ? <Text dimColor>{parts.footer}</Text> : ''}
        </Box>
      ) as never
    }
    if (!looksLikeMarkdown(text)) return next(e)
    const drawn = await drawMarkdown($ as never, e.surface, text, columns)
    return drawn === null ? next(e) : ((<Box paddingLeft={5}>{drawn as never}</Box>) as never)
  })

  // ---------------------------------------------------------------- status line / panel (`display`)

  // The run's progress at the end of the engine's own hint line; the engine keeps drawing the rest.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (rt.options.display !== 'statusline') return next(e)
    const tail = await statusTail($)
    if (tail === null) return next(e)
    return next({ ...e, props: { ...e.props, tail: e.props.tail ? `${e.props.tail} · ${tail}` : tail } })
  })

  // A row above the prompt while a run is open; what else is drawn there stays under it.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (rt.options.display !== 'panel' || e.props.hasSurvey) return next(e)
    const el = $.ui.resolve(e) as { Box: any; Text: any }
    const panel = await progressPanel($, el)
    if (panel === null) return next(e)
    const { Box } = el
    return (
      <Box flexDirection="column">
        {panel as never}
        {(await next(e)) as never}
      </Box>
    ) as never
  })

  // ---------------------------------------------------------------- guards

  // The lead's own Agent calls are held to the subagents the config routes to: none at all when
  // every category is an external agent, else only those types, on their models.
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    if (!live()) return next(e)
    const rule = agentCallRule(await config(), e as { subagent_type?: unknown; model?: unknown })
    if (rule === null) return next(e)
    if ('deny' in rule) return { deny: rule.deny }
    const { model: _drop, ...rest } = e as typeof e & { model?: string }
    return next((rule.model === undefined ? rest : { ...rest, model: rule.model }) as typeof e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'oh-my-herdr: the subagent guard failed; try again' }))

  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    if (!live() || rt.paths === null) return next(e)
    const engine = host()
    const run = await engine.state.run.get()
    if (run === null) return next(e)
    const file = 'file_path' in e && typeof e.file_path === 'string' ? e.file_path : 'notebook_path' in e && typeof e.notebook_path === 'string' ? e.notebook_path : null
    if (file === null) return next(e)
    const rel = relativeTo(rt.paths.root, file)
    if (rel === null) return next(e)
    const plan = await loadPlan(run.id)
    const owner = plan ? ownerOf(rel, plan, run) : null
    if (owner === null) return next(e)
    // The subagent that owns the file is the one writing it.
    const caller = (e as { agentId?: string }).agentId
    if (caller !== undefined && owner.worker !== null) {
      const w = (await engine.state.workers.get())[owner.worker]
      if (w && subagentIdOf(w) === caller) return next(e)
    }
    return {
      deny: `oh-my-herdr: ${rel} belongs to task ${owner.task}${owner.worker ? ` (worker ${owner.worker})` : ''}, which is still running (owns ${owner.owns}). Wait until it settles, or abandon/tear down that task first.`,
    }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'oh-my-herdr: the file-ownership guard failed; try again' }))

  // ---------------------------------------------------------------- background shells
  // A `pgrep -f` that finds its own zsh never ends; a subagent that reports with a command still
  // in the background leaves it running for good. Deny the first; stop the second at the end.

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (!live() || e.tool !== 'Bash') return next(e)
    const shell = await shellOf($)
    const hit = wrapsCommand(shell) ? selfMatchingPgrep(e.command) : null
    if (hit !== null) return { deny: selfMatchText(hit, shell) }
    const result = await next(e)
    if (e.agentId !== undefined && 'result' in result) {
      const id = backgroundIdOf(result.result, result.text)
      if (id !== null) shells.add(e.agentId, id)
    }
    return result
  }).catch(($, e, next) => next(e))

  // Before a subagent ends: its own shells still running send it back once to stop them.
  on('classic.SubagentStop', async ($, e, next) => {
    const result = await next(e)
    if (!live() || e.stop_hook_active || result.block !== undefined) return result
    const left = leftoverShells(shells.of(e.agent_id), e.background_tasks)
    return left.length === 0 ? result : { ...result, block: leftoverText(left, 'TaskStop') }
  }).catch(($, e, next) => next(e))

  // ---------------------------------------------------------------- compaction and continuing

  on('session.compact', async ($, e, next) => {
    const result = await next(e)
    if (!live() || e.agentId !== undefined || 'skip' in result) return result
    const engine = host()
    engine.clock.after(0, () => {
      void (async () => {
        const run = await refreshRun()
        if (run === null) return
        await engine.session.append({
          message: {
            type: 'user',
            content: [{ type: 'text', text: `[oh-my-herdr] Board after compaction — trust this over memory:\n\n${statusText(run, await workers())}` }],
          },
        })
      })().catch(() => undefined)
    })
    return result
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    if (live() && e.origin.kind === 'composer') await host().state.continueCount.set(() => 0)
    // A worker subagent's own "task finished" notification: the mod wakes the lead once its wave
    // (or the scouts) settles, with every result, so this one would only interrupt.
    if (!live() || e.origin.kind !== 'task-notification') return next(e)
    const ids = Object.values(await host().state.workers.get())
      .map(subagentIdOf)
      .filter((id): id is string => id !== null)
    const hit = ids.find(id => e.text.includes(id))
    if (hit === undefined) return next(e)
    return { drop: `oh-my-herdr: worker subagent ${hit} finished; its report is in result.md and the lead is woken when the wave settles` }
  }).catch(($, e, next) => next(e))


  // Wake-ups wait for the end of the lead's own turn, where their stale check runs again.
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) leadTurn.open = true
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) {
      leadTurn.open = false
      if (live()) void flushWake().catch(() => undefined)
    }
    // A worker subagent's run ended: its answer is its report.
    if (live() && e.agentId !== undefined) void onSubagentEnd(e.agentId, e.reason, e.answer).catch(() => undefined)
    // Whatever it left in the background is stopped now: nothing else would.
    if (live() && e.agentId !== undefined) await stopShells($, e.agentId, shells.take(e.agentId))
    if (!live() || !rt.options.autoContinue || e.agentId !== undefined || e.reason !== 'answer') return result
    void maybeContinue().catch(() => undefined)
    return result
  })
}

/** Each subagent's background shells, by agent id. A reload forgets them: the stop is best-effort. */
const shells = new ShellLedger()
let loginShell: string | null = null

/** The shell Bash runs commands in (Claude Code's override, else the login shell), read once. */
async function shellOf($: EngineInterface): Promise<string> {
  loginShell ??= (await $.env.get('CLAUDE_CODE_SHELL')) || (await $.env.get('SHELL')) || ''
  return loginShell
}

/** Stop a finished subagent's background shells; one that already ended answers an error, which is fine. */
async function stopShells($: EngineInterface, agentId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  const outcomes = await Promise.all(
    ids.map(id =>
      $.tool
        .call({ tool: 'TaskStop', task_id: id })
        .then(r => ('deny' in r && r.deny !== undefined) || ('isError' in r && r.isError === true) ? null : id)
        .catch(() => null),
    ),
  )
  const stopped = outcomes.filter((id): id is string => id !== null)
  if (stopped.length > 0) $.ui.log(`oh-my-herdr: stopped ${stopped.length} background command${stopped.length === 1 ? '' : 's'} subagent ${agentId} left running (${stopped.join(', ')})`)
}

async function maybeContinue(): Promise<void> {
  const engine = host()
  const count = await engine.state.continueCount.get()
  if (count >= rt.options.autoContinueMax) return
  if ((await engine.state.wake.get()).sections.length > 0) return // a wake-up held during the turn goes out now
  const run = await refreshRun()
  if (run === null) return
  const open = run.waves.some(w => !w.gatePassed) || run.waves.some(w => w.tasks.some(t => t.status !== 'verified' && t.status !== 'abandoned'))
  if (!open) return
  const ws = Object.values(await engine.state.workers.get())
  if (ws.some(w => ACTIVE.has(w.phase))) return // workers still out: their wake-up comes by itself
  // Stop when the turn asked the user something.
  const messages = await engine.session.messages()
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'user' && !(m as { toolResults?: unknown[] }).toolResults?.length) break
    if (m.role === 'assistant' && m.toolUses.some(u => u.tool === 'AskUserQuestion')) return
  }
  await engine.state.continueCount.set(c => c + 1)
  await engine.prompt.submit({
    text: `[oh-my-herdr] auto-continue ${count + 1}/${rt.options.autoContinueMax}: the run still has open tasks or gates and no worker is busy. Continue the ulw loop (omh_status show), or say plainly what you need from the user.`,
  })
}
