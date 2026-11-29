// Background shells, as the Claude Code mod handles them (core/shells.ts):
//  - a `pgrep -f` / `pkill -f` whose pattern matches its own wrapper shell is refused before the
//    shell starts. `shell.create.before` names the shell (zsh, bash…) but no session, so it holds
//    every session of this lead's opencode;
//  - a subagent session that goes idle with its own shells still running is told once to stop
//    them. opencode wakes that session when its shell ends, so nothing is left unowned; but a
//    loop that never ends keeps the subagent from finishing. The plugin API cannot stop a shell
//    itself (no list or remove on context.shell), so there is no forced stop here.

import { randomUUID } from 'node:crypto'

import type { Engine } from '../../../core/host'
import { rt } from '../../../core/runtime'
import { leftoverText, selfMatchingPgrep, selfMatchText, wrapsCommand, type RunningTask } from '../../../core/shells'

type ShellCreate = { command: string; shell: string }
type IdleBackground = { kind: string; sessionID: string; shellID?: string; command?: string }
type IdleEvent = { sessionID: string; background?: ReadonlyArray<IdleBackground> }

export type ShellsHost = {
  shell: { hook: (name: string, fn: (event: any) => Promise<void>) => Promise<void> }
  session: {
    hook: (name: string, fn: (event: any) => Promise<void>) => Promise<void>
    synthetic: (input: any) => Promise<unknown>
  }
}

/** Throws the refusal when the command's pgrep -f would find the shell running it. */
export function checkShell(event: ShellCreate): void {
  if (rt.$ === null || !wrapsCommand(event.shell)) return
  const hit = selfMatchingPgrep(event.command)
  if (hit !== null) throw new Error(selfMatchText(hit, event.shell))
}

/** A subagent session's own shells still running when it goes idle; none for the lead. */
export function ownShells(event: IdleEvent, lead: string | null): RunningTask[] {
  if (event.sessionID === lead) return []
  return (event.background ?? [])
    .filter(b => b.kind === 'shell' && b.sessionID === event.sessionID && typeof b.shellID === 'string')
    .map(b => ({ id: b.shellID!, type: 'shell', status: 'running', ...(b.command !== undefined && { command: b.command }) }))
}

export async function installShells(ctx: ShellsHost, engine: Engine): Promise<void> {
  // Once per session: a shell it means to keep is its call after that.
  const told = new Set<string>()

  await ctx.shell.hook('create.before', async (raw: unknown) => {
    checkShell(raw as ShellCreate)
  })

  await ctx.session.hook('experimental.idle', async (raw: unknown) => {
    const event = raw as IdleEvent
    if (rt.$ === null || told.has(event.sessionID)) return
    const left = ownShells(event, engine.lead.session)
    if (left.length === 0) return
    told.add(event.sessionID)
    await ctx.session
      .synthetic({
        sessionID: event.sessionID,
        text: leftoverText(left, 'your shell tool (kill the process)', false),
        delivery: 'queue',
        id: `msg_omh_shells_${randomUUID()}`,
        description: 'oh-my-herdr: background shells still running',
        metadata: { source: 'oh-my-herdr', shells: left.map(t => t.id) },
      })
      .catch(err => engine.ui.log(`oh-my-herdr: could not tell ${event.sessionID} about its shells: ${(err as Error).message}`))
  })
}
