// Background shells a subagent leaves behind: the self-matching pgrep check and the ledger.

import { describe, expect, test } from 'bun:test'

import { backgroundIdOf, leftoverShells, leftoverText, selfMatchingPgrep, selfMatchText, shellName, ShellLedger, wrapsCommand } from '../shells'

describe('selfMatchingPgrep', () => {
  test('the lumewarp wait loop is caught', () => {
    const cmd = 'while pgrep -f "frozen pytest -q" >/dev/null; do sleep 10; done; tail -15 /tmp/x.output'
    expect(selfMatchingPgrep(cmd)).toEqual({ tool: 'pgrep', pattern: 'frozen pytest -q' })
  })

  test('combined flags, --full, pkill and a path to the binary', () => {
    expect(selfMatchingPgrep('pgrep -af "oha|mock-upstream" | grep -v pgrep')?.pattern).toBe('oha|mock-upstream')
    expect(selfMatchingPgrep("pgrep --full 'uvicorn app'")?.pattern).toBe('uvicorn app')
    expect(selfMatchingPgrep('pkill -9 -f bench/scripts/run.sh; sleep 3')).toEqual({ tool: 'pkill', pattern: 'bench/scripts/run.sh' })
    expect(selfMatchingPgrep('/usr/bin/pgrep -f server')?.tool).toBe('pgrep')
  })

  test('inside $( ) and after &&', () => {
    expect(selfMatchingPgrep('cd x && n=$(pgrep -fc "node dev")')?.pattern).toBe('node dev')
  })

  test('inside sh -c and eval scripts, behind timeout', () => {
    const cmd = `timeout 175 sh -c 'while pgrep -f "pytest -q$" >/dev/null; do sleep 5; done'; tail -c 300 full.txt`
    expect(selfMatchingPgrep(cmd)?.pattern).toBe('pytest -q$')
    expect(selfMatchingPgrep(`eval 'pkill -f "node server"'`)?.tool).toBe('pkill')
    expect(selfMatchingPgrep(`bash -c 'echo hi'`)).toBeNull()
  })

  test('an option value is not the pattern', () => {
    expect(selfMatchingPgrep('pgrep -u andy -f "make test"')?.pattern).toBe('make test')
  })

  test('no -f, a bracketed pattern, or no pgrep at all pass', () => {
    expect(selfMatchingPgrep('while pgrep -x cargo >/dev/null; do sleep 5; done')).toBeNull()
    expect(selfMatchingPgrep('pgrep -f "[f]rozen pytest -q"')).toBeNull()
    expect(selfMatchingPgrep('grep -f patterns.txt file')).toBeNull()
    expect(selfMatchingPgrep('echo pgrep -f is risky')).toBeNull()
  })
})

describe('shells', () => {
  test('zsh and bash wrap commands; an unknown or missing shell does not count', () => {
    expect(shellName('/usr/bin/zsh')).toBe('zsh')
    expect(wrapsCommand('/bin/zsh')).toBe(true)
    expect(wrapsCommand('bash')).toBe(true)
    expect(wrapsCommand('/usr/bin/fish')).toBe(false)
    expect(wrapsCommand(undefined)).toBe(false)
  })

  test('the refusal names the shell and a way round it', () => {
    const text = selfMatchText({ tool: 'pgrep', pattern: 'frozen pytest -q' }, '/bin/zsh')
    expect(text).toContain("zsh -c '…'")
    expect(text).toContain('pgrep -f "[f]rozen pytest -q"')
    expect(selfMatchText({ tool: 'pkill', pattern: 'x' }, 'bash')).toContain('kill the bash')
  })
})

describe('background ids', () => {
  test('from the record, else from the text in both wordings', () => {
    expect(backgroundIdOf({ backgroundTaskId: 'b123' }, '')).toBe('b123')
    expect(backgroundIdOf(null, 'Command running in background with ID: b6e3amv4t. Output is being written to: /tmp/x')).toBe('b6e3amv4t')
    expect(backgroundIdOf({ stdout: '' }, 'Command was moved to the background (ID: b0eiqc4ca) after running for 180s.')).toBe('b0eiqc4ca')
    expect(backgroundIdOf({ stdout: 'ok' }, 'ok')).toBeNull()
  })

  test('the ledger keeps ids per agent and forgets them once taken', () => {
    const l = new ShellLedger()
    l.add('a1', 'b1')
    l.add('a1', 'b2')
    l.add('a2', 'b3')
    expect(l.of('a1')).toEqual(['b1', 'b2'])
    expect(l.take('a1')).toEqual(['b1', 'b2'])
    expect(l.of('a1')).toEqual([])
    expect(l.of('a2')).toEqual(['b3'])
  })

  test('leftovers: only the agent\'s own shells still running', () => {
    const running = [
      { id: 'b1', type: 'shell', status: 'running', command: 'while pgrep -f x; do sleep 10; done' },
      { id: 'b2', type: 'shell', status: 'completed' },
      { id: 'b9', type: 'shell', status: 'running' },
      { id: 'b3', type: 'subagent', status: 'running' },
    ]
    const left = leftoverShells(['b1', 'b2', 'b3'], running)
    expect(left.map(t => t.id)).toEqual(['b1'])
    expect(leftoverShells(['b1'], undefined)).toEqual([])
    const text = leftoverText(left, 'TaskStop')
    expect(text).toContain('1 background command of yours')
    expect(text).toContain('- b1: while pgrep -f x')
    expect(text).toContain('TaskStop')
  })
})
