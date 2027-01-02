// /ulw starts the same loop the Claude Code command starts, with opencode's tool names. /omh is a
// server command with no return channel, so every answer is delivered back into the session as a
// synthetic message (the TUI part takes the immediate path in T8).

import { randomUUID } from 'node:crypto'

import { type Answer, approveRun, check, closeRun, listRuns, parseApproveArgs, planFile, quotaReport, status, teardown } from '../../../core/actions'
import { cleanRun } from '../../../core/clean'
import { sanitizeInline } from '../../../core/review'
import { reviewNotice, type ReviewAnswer } from '../../../core/review-run'
import { reviewCommand } from '../../../core/review-talk'
import { kindText, routedSubagents } from '../../../core/config'
import { config } from '../../../core/runtime'
import { handedOffText, ulwPrompt } from '../../../core/text'
import { ensureLead, claimLead, leadSession } from './lead'

type CommandInvocationLike = {
  sessionID: string
  prompt: { text: string }
  delivery: string
}

type CommandDefinitionLike = {
  name: string
  description?: string
  execute: (input: CommandInvocationLike) => Promise<void>
}

type CommandEditorLike = { add: (definition: CommandDefinitionLike) => void }
export type CommandHost = {
  command: { transform: (fn: (editor: CommandEditorLike) => void | Promise<void>) => Promise<void> }
  session: {
    prompt: (input: any) => Promise<unknown>
    synthetic: (input: any) => Promise<unknown>
  }
}

/** The shared prompt, with the subagent kinds this config actually routes (like CC's /ulw). */
export async function ulwText(goal: string): Promise<string> {
  const cfg = await config().catch(() => null)
  return ulwPrompt(goal, cfg === null ? null : routedSubagents(cfg).map(kindText), 'opencode')
}

/** Claim the lead and prompt its session; the command defers this until its own dispatch is done. */
export async function startUlw(ctx: CommandHost, sessionID: string, goal: string): Promise<unknown> {
  await claimLead(sessionID)
  const text = await ulwText(goal)
  return ctx.session.prompt({
    sessionID,
    text,
    delivery: 'queue',
    id: `msg_omh_ulw_${randomUUID()}`,
    metadata: { source: 'oh-my-herdr', command: 'ulw' },
  })
}

function short(text: string): string {
  const limit = 12_000
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… (${text.length - limit} more characters)`
}

/** The text /omh would print; separated so tests and the TUI RPC path can reuse it. */
export async function omhText(args: string): Promise<string> {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const sub = words[0] ?? 'status'
  switch (sub) {
    case 'status':
      return (await status(words[1] === 'full' ? 'full' : 'brief')).text
    case 'quota':
      return (await quotaReport()).text
    case 'check':
      return (await check()).text
    case 'teardown':
      return (await teardown(undefined)).text
    case 'approve':
      return '/omh approve needs an open session' // deliverOmh handles it: it may open a worktree in the background
    case 'review':
      return words.length <= 1 ? (await reviewCommand([])).text : '/omh review <url|number> needs an open session'
    case 'runs':
      return (await listRuns()).text
    case 'close': {
      const rest = words.slice(1)
      const force = rest.includes('force') || rest.includes('--force')
      return (await closeRun(rest.find(w => w !== 'force' && w !== '--force'), force)).text
    }
    case 'clean':
      return (await cleanRun(words[1])).text
    case 'plan': {
      const file = await planFile()
      return file === null ? 'no plan.md yet; the lead writes it with omh_status action "draft"' : `plan.md: ${file}`
    }
    case 'board':
      return 'the board is drawn by the opencode TUI part; this server command has no pane to open'
    default:
      return 'usage: /omh status [full] | plan | approve [run] [here] [force] | review [<url|number> [again]] | runs | close [run] [force] | clean [run] | quota | check | board | teardown'
  }
}

/** Deliver an /omh answer into the invoking session; server commands have no text return channel. */
export async function deliverOmh(ctx: CommandHost, sessionID: string, args: string): Promise<string> {
  await ensureLead(sessionID)
  const words = args.trim().split(/\s+/).filter(Boolean)
  const sub = words[0] ?? 'status'
  const sendNote = (msg: string, description = 'oh-my-herdr /omh approve') =>
    ctx.session
      .synthetic({
        sessionID,
        text: short(msg),
        delivery: 'queue',
        id: `msg_omh_omh_${randomUUID()}`,
        description,
        metadata: { source: 'oh-my-herdr', command: 'omh' },
        resume: false,
      })
      .catch(err => console.error(`[oh-my-herdr] /omh approve notify failed: ${(err as Error).message}`))

  if (sub === 'approve') {
    const { run, here, force } = parseApproveArgs(words.slice(1))
    const answer = await approveRun(run, { here, force })
    if (answer.background) {
      const text = short(answer.text)
      // Started before anything that can fail: the launch holds a lock only it releases.
      const opened = answer.background(msg => void sendNote(msg)).catch((err): Answer => ({ ok: false, text: `approve failed: ${(err as Error).message}` }))
      if (leadSession() === sessionID) await claimLead(sessionID)
      await sendNote(text, 'oh-my-herdr /omh')
      void opened.then(res => sendNote(res.ok ? handedOffText(res.text) : res.text))
      return text
    }
    const wake = answer.ok && answer.wake !== undefined
    const text = short(wake ? `${answer.text}\n\n${answer.wake}` : answer.text)
    if (wake || leadSession() === sessionID) await claimLead(sessionID)
    await ctx.session.synthetic({
      sessionID,
      text,
      delivery: 'queue',
      id: `msg_omh_omh_${randomUUID()}`,
      description: 'oh-my-herdr /omh',
      metadata: { source: 'oh-my-herdr', command: 'omh' },
      ...(wake ? {} : { resume: false }),
    })
    return text
  }

  if (sub === 'review') {
    const answer = await reviewCommand(words.slice(1))
    const text = short(answer.text)
    if (answer.background) {
      const isReview = answer.kind === 'review'
      const done = answer
        .background(msg => {
          const line = sanitizeInline(msg.split('\n')[0] ?? msg, 140)
          if (line) void sendNote(line, 'oh-my-herdr /omh review')
          console.log(`[oh-my-herdr] ${msg}`)
        })
        .catch((err): ReviewAnswer => ({ ok: false, text: `review failed: ${(err as Error).message}` }))
      await sendNote(text, 'oh-my-herdr /omh review')
      void done.then(res => {
        if (isReview) {
          const line = reviewNotice(res)
          if (!res.ok) console.error(`[oh-my-herdr] ${res.text}`)
          return sendNote(line, 'oh-my-herdr /omh review') // resume: false — never start a turn
        }
        if (!res.ok) console.error(`[oh-my-herdr] ${res.text}`)
        // A failure may quote the reviewer's screen: only its first line enters the conversation.
        const note = res.ok ? res.text : sanitizeInline(res.text.split('\n')[0] ?? '', 200)
        return sendNote(note, 'oh-my-herdr /omh review') // resume: false
      })
      return text
    }
    await sendNote(text, 'oh-my-herdr /omh review')
    return text
  }

  const text = short(await omhText(args))
  if (leadSession() === sessionID) await claimLead(sessionID)
  await ctx.session.synthetic({
    sessionID,
    text,
    delivery: 'queue',
    id: `msg_omh_omh_${randomUUID()}`,
    description: 'oh-my-herdr /omh',
    metadata: { source: 'oh-my-herdr', command: 'omh' },
    // Server-command output must not start an unrequested model turn.
    resume: false,
  })
  return text
}

function commandText(raw: string, name: string): string {
  return raw.trim().replace(new RegExp(`^/${name}\\b\\s*`), '')
}

export async function installCommands(ctx: CommandHost): Promise<void> {
  await ctx.command.transform(editor => {
    editor.add({
      name: 'ulw',
      description: 'oh-my-herdr: ultrawork — plan, fan out to worker agents, verify',
      execute: async input => {
        const goal = commandText(input.prompt.text, 'ulw')
        // The command's own dispatch is still open; prompt once it has returned.
        setTimeout(() => {
          void startUlw(ctx, input.sessionID, goal).catch(err => console.error(`[oh-my-herdr] /ulw could not start: ${(err as Error).message}`))
        }, 0)
      },
    })
    editor.add({
      name: 'omh',
      description: 'oh-my-herdr: status | plan | approve | review | runs | close | quota | check | board | teardown',
      execute: async input => {
        const args = commandText(input.prompt.text, 'omh')
        try {
          await deliverOmh(ctx, input.sessionID, args)
        } catch (err) {
          console.error(`[oh-my-herdr] /omh failed: ${(err as Error).message}`)
        }
      },
    })
  })
}
