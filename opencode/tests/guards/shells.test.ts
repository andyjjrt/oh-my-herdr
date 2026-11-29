// Background shells in opencode: a self-matching pgrep -f is refused when its shell starts, and a
// subagent session going idle with its own shells still running is told once to stop them.

import { afterEach, describe, expect, test } from 'bun:test'

import { installShells } from '../../src/server/shells'
import { resetForTest } from '../server/fake'
import { fire, startGuards } from './fixture'

afterEach(() => {
  resetForTest()
})

async function startShells() {
  const started = await startGuards()
  await installShells(started.fake.context as any, started.engine)
  started.engine.lead.session = 'ses_lead'
  return started
}

const LOOP = 'while pgrep -f "frozen pytest -q" >/dev/null; do sleep 10; done'

describe('self-matching pgrep', () => {
  test('refused under zsh, with the way round it', async () => {
    const { fake, hooks } = await startShells()
    try {
      const err = await fire(hooks, 'shell', 'create.before', { command: LOOP, shell: '/usr/bin/zsh', cwd: '/w', timeout: 0, env: {} }).then(
        () => null,
        (e: Error) => e,
      )
      expect(err?.message).toContain('matches its own zsh')
      expect(err?.message).toContain('[f]rozen pytest -q')
    } finally {
      await fake.close()
    }
  })

  test('a safe command, or a shell that does not wrap, starts', async () => {
    const { fake, hooks } = await startShells()
    try {
      await fire(hooks, 'shell', 'create.before', { command: 'pgrep -x cargo', shell: '/bin/zsh', cwd: '/w', timeout: 0, env: {} })
      await fire(hooks, 'shell', 'create.before', { command: LOOP, shell: '/usr/bin/fish', cwd: '/w', timeout: 0, env: {} })
    } finally {
      await fake.close()
    }
  })
})

describe('a subagent idle with its own shells', () => {
  const shell = (sessionID: string, shellID: string) => ({ kind: 'shell', sessionID, shellID, command: LOOP })

  test('told once; the lead and a descendant\'s shells are left alone', async () => {
    const { fake, hooks } = await startShells()
    try {
      await fire(hooks, 'session', 'experimental.idle', { sessionID: 'ses_lead', background: [shell('ses_lead', 'sh1'), shell('ses_child', 'sh2')] })
      expect(fake.synthetic).toHaveLength(0)
      await fire(hooks, 'session', 'experimental.idle', { sessionID: 'ses_child', background: [shell('ses_child', 'sh2'), shell('ses_grandchild', 'sh3')] })
      expect(fake.synthetic).toHaveLength(1)
      expect(fake.synthetic[0].sessionID).toBe('ses_child')
      expect(fake.synthetic[0].text).toContain('- sh2: while pgrep')
      expect(fake.synthetic[0].text).not.toContain('sh3')
      expect(fake.synthetic[0].text).not.toContain('stopped when you end')
      await fire(hooks, 'session', 'experimental.idle', { sessionID: 'ses_child', background: [shell('ses_child', 'sh2')] })
      expect(fake.synthetic).toHaveLength(1)
    } finally {
      await fake.close()
    }
  })
})
