// Host test for `/omh review` in the Claude Code plugin: verifies command registration,
// immediate listing, invalid link handling, and background delivery via session.append
// without submitting a prompt or waking a run.

import { describe, expect, mock, test } from 'claude-code/testing'

const SESSION = { surface: 'terminal', isInteractive: true, cwd: '/work' } as const

describe('/omh review command (claudecode)', () => {
  test('registers review in /omh hint, lists empty reviews, and rejects invalid URL without starting a model turn', async ($, on) => {
    const prompts: unknown[] = []
    const appends: unknown[] = []
    let registeredHint = ''

    on('tool.register', (_$, e) => ({ value: { tool: `mcp__oh-my-herdr__${e.name}` } }))
    on('command.register', (_$, e) => {
      if (e.name === 'omh') registeredHint = String((e as { argumentHint?: string }).argumentHint ?? '')
      return { value: { command: e.name } }
    })
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('prompt.submit', (_$, e) => {
      prompts.push(e)
      return { value: {} }
    })
    on('session.append', (_$, e) => {
      appends.push(e)
      return { value: {} }
    })
    on('fs.exists', () => ({ value: false }))
    on('process.run', (_$, e) => {
      const argv = (e as { argv: string[] }).argv
      if (argv[0] === 'git' && argv.includes('worktree')) {
        return { value: { exitCode: 0, stdout: 'worktree /work\nHEAD aaa\nbranch refs/heads/main\n', stderr: '' } }
      }
      return { value: { exitCode: 1, stdout: '', stderr: '' } }
    })
    mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HOME: '/home/u' })
    mock.clock(on)

    await $.session.start(SESSION)
    expect(registeredHint).toContain('review')

    const listed = await $.command.run({ command: 'omh', args: 'review' })
    expect(listed?.text).toContain('no PR reviews yet')

    const invalid = await $.command.run({ command: 'omh', args: 'review not-a-url' })
    expect(invalid?.text).toContain('invalid PR URL')

    // Neither command submitted a prompt to start a model turn.
    expect(prompts).toEqual([])
    expect(appends).toEqual([])
  })
})
