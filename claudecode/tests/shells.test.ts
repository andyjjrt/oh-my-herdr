// Background shells through the mod: a self-matching `pgrep -f` is denied before it runs, a
// subagent finishing with its own shells still running is sent back once, and whatever it left is
// stopped with TaskStop when its run ends.

import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const SESSION = { surface: 'terminal', isInteractive: true, cwd: '/work' } as const
const LOOP = 'while pgrep -f "frozen pytest -q" >/dev/null; do sleep 10; done'

/** The engine beneath the mod: Bash answers (backgrounded for `slow`), TaskStop is recorded. */
function engine(on: On) {
  const stopped: string[] = []
  const ran: string[] = []
  on('tool.register', ($, e) => ({ value: { tool: `mcp__oh-my-herdr__${e.name}` } }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('classic.SubagentStop', () => ({}))
  on('turn.complete', (_$: any, e: any) => ({ text: e.answer }))
  on('tool.call', (_$: any, e: any) => {
    if (e.tool === 'TaskStop') {
      stopped.push(e.task_id)
      return { result: { message: 'stopped' } }
    }
    ran.push(e.command)
    if (e.command === 'slow') return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b0eiqc4ca' }, text: 'Command was moved to the background (ID: b0eiqc4ca) after running for 180s.' }
    return { result: { stdout: 'ok', stderr: '', interrupted: false }, text: 'ok' }
  })
  return { stopped, ran }
}

async function start($: any, on: On, shell = '/usr/bin/zsh') {
  const seen = engine(on)
  mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HOME: '/home/u', SHELL: shell })
  mock.clock(on)
  await $.session.start(SESSION)
  return seen
}

const bash = ($: any, command: string, agentId?: string) => $.tool.call({ tool: 'Bash', command, ...(agentId !== undefined && { agentId }) } as never)

describe('self-matching pgrep', () => {
  test('denied under zsh, before it runs, with the way round it', async ($, on) => {
    const seen = await start($, on)
    const r: any = await bash($, LOOP, 'ag1')
    expect(r.deny ?? r.text).toContain('matches its own zsh')
    expect(r.deny ?? r.text).toContain('[f]rozen pytest -q')
    expect(seen.ran).toEqual([])
  })

  test('the lead is held to it too; a bracketed pattern or pgrep -x runs', async ($, on) => {
    const seen = await start($, on)
    const r: any = await bash($, 'pkill -f bench/scripts/run.sh')
    expect(r.deny ?? r.text).toContain('kill the zsh')
    await bash($, 'pgrep -f "[f]rozen pytest -q"', 'ag1')
    await bash($, 'while pgrep -x cargo >/dev/null; do sleep 5; done', 'ag1')
    expect(seen.ran.length).toBe(2)
  })

  test('a shell that does not wrap commands is let through', async ($, on) => {
    const seen = await start($, on, '/usr/bin/fish')
    await bash($, LOOP, 'ag1')
    expect(seen.ran).toEqual([LOOP])
  })
})

describe('shells a subagent leaves running', () => {
  const stop = (agentId: string, running: { id: string; status: string }[], active = false) =>
    ({
      session_id: 's',
      transcript_path: '/t',
      cwd: '/work',
      agent_id: agentId,
      agent_type: 'general-purpose',
      agent_transcript_path: '/t2',
      stop_hook_active: active,
      background_tasks: running.map(t => ({ ...t, type: 'shell', description: 'slow', command: 'slow' })),
    }) as never

  test('sent back once while its own shell runs; not for another agent\'s shell', async ($, on) => {
    await start($, on)
    await bash($, 'slow', 'ag1')
    const first: any = await $.classic.SubagentStop(stop('ag1', [{ id: 'b0eiqc4ca', status: 'running' }]))
    expect(first.block).toContain('b0eiqc4ca')
    expect(first.block).toContain('TaskStop')
    const again: any = await $.classic.SubagentStop(stop('ag1', [{ id: 'b0eiqc4ca', status: 'running' }], true))
    expect(again.block).toBeUndefined()
    const other: any = await $.classic.SubagentStop(stop('ag2', [{ id: 'b0eiqc4ca', status: 'running' }]))
    expect(other.block).toBeUndefined()
  })

  test('its end stops what it left, once; the lead\'s own shells are not touched', async ($, on) => {
    const seen = await start($, on)
    await bash($, 'slow', 'ag1')
    await bash($, 'slow') // the lead's
    await $.turn.complete({ agentId: 'ag1', reason: 'answer', answer: 'done', durationMs: 5, isAborted: false, turnId: 't1' } as never)
    expect(seen.stopped).toEqual(['b0eiqc4ca'])
    await $.turn.complete({ agentId: 'ag1', reason: 'answer', answer: 'again', durationMs: 5, isAborted: false, turnId: 't2' } as never)
    await $.turn.complete({ reason: 'answer', answer: 'lead', durationMs: 5, isAborted: false, turnId: 't3' } as never)
    expect(seen.stopped).toEqual(['b0eiqc4ca'])
  })
})
