import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { approvePlan, draftPlan, writePlan } from '../../../core/actions'
import { setup, waitFor, resetForTest } from './fake'

afterEach(() => {
  resetForTest()
})

describe('commands', () => {
  test('registers /ulw and /omh', async () => {
    const { fake } = await setup({ tools: false })
    try {
      expect(fake.commands.map(command => command.name).sort()).toEqual(['omh', 'ulw'])
    } finally {
      await fake.close()
    }
  })

  test('/ulw makes its session the lead and prompts it with the opencode tool names', async () => {
    const { fake, engine } = await setup({ tools: false })
    try {
      const ulw = fake.commands.find(command => command.name === 'ulw')!
      await ulw.execute({ sessionID: 'ses_ulw', prompt: { text: 'hello' }, delivery: 'queue' })
      await waitFor(() => fake.prompts.length === 1)
      expect(engine.lead.session).toBe('ses_ulw')
      expect(fake.prompts[0].sessionID).toBe('ses_ulw')
      expect(fake.prompts[0].text).toContain('ulw — ultrawork')
      expect(fake.prompts[0].text).toContain('`omh_dispatch`')
      expect(fake.prompts[0].text).toContain('`omh_*` tools')
      expect(fake.prompts[0].text).not.toContain('mcp__oh-my-herdr__')
    } finally {
      await fake.close()
    }
  })

  test('/omh approve binds the session and restores its session field in lead.json', async () => {
    const { fake } = await setup({ tools: false })
    try {
      expect((await draftPlan('# Demo\n\nGoal: demonstrate the port.\n', 'demo')).ok).toBe(true)
      const omh = fake.commands.find(command => command.name === 'omh')!
      await omh.execute({ sessionID: 'ses_approve', prompt: { text: 'approve here' }, delivery: 'queue' })
      const run = (await readFile(join(fake.root, '.omh/current-run'), 'utf8')).trim()
      const lead = JSON.parse(await readFile(join(fake.root, '.omh/runs', run, 'lead.json'), 'utf8'))
      expect(lead).toMatchObject({ pane: 'w1:p1', session: 'ses_approve' })
      expect(fake.synthetic.at(-1)!.text).toContain('now leads')
      expect(fake.synthetic.at(-1)!.resume).toBeUndefined()
    } finally {
      await fake.close()
    }
  })

  test('/omh approve in a non-git checkout falls back to this session with a note', async () => {
    const { fake } = await setup({ tools: false })
    try {
      expect((await draftPlan('# Demo\n\nGoal: demonstrate the port.\n', 'demo')).ok).toBe(true)
      const omh = fake.commands.find(command => command.name === 'omh')!
      await omh.execute({ sessionID: 'ses_approve_nogit', prompt: { text: 'approve' }, delivery: 'queue' })
      expect(fake.synthetic.at(-1)!.text).toContain('not a git repository')
      expect(fake.synthetic.at(-1)!.text).toContain('now leads')
    } finally {
      await fake.close()
    }
  })

  test('/ulw lists the oc-subagent kinds the config routes', async () => {
    const { fake } = await setup({ tools: false })
    try {
      await mkdir(join(fake.root, '.omh'), { recursive: true })
      await writeFile(
        join(fake.root, '.omh/config.json'),
        JSON.stringify({
          profiles: { oc: { agent: 'oc-subagent', family: 'deepseek', subagent_type: 'Explore', model: 'haiku' } },
          categories: { explore: ['oc'] },
        }),
      )
      const ulw = fake.commands.find(command => command.name === 'ulw')!
      await ulw.execute({ sessionID: 'ses_ulw_route', prompt: { text: 'hello' }, delivery: 'queue' })
      await waitFor(() => fake.prompts.length === 1)
      expect(fake.prompts[0].text).toContain('only these (type · model, as the config routes them): Explore · haiku')
    } finally {
      await fake.close()
    }
  })

  test('/omh status delivers the board as a synthetic message', async () => {
    const { fake } = await setup({ tools: false })
    try {
      expect((await draftPlan('# Demo\n\nGoal: demonstrate the port.\n', 'demo')).ok).toBe(true)
      expect((await approvePlan()).ok).toBe(true)
      expect(
        (
          await writePlan({
            goal: 'Demo',
            waves: [
              {
                id: 1,
                gate: 'tests pass',
                tasks: [{ id: 't1', title: 'Task one', intent: 'implement', category: 'deep', owns: ['a.ts'], deps: [] }],
              },
            ],
          })
        ).ok,
      ).toBe(true)

      const omh = fake.commands.find(command => command.name === 'omh')!
      await omh.execute({ sessionID: 'ses_status', prompt: { text: 'status' }, delivery: 'queue' })
      const delivered = fake.synthetic.at(-1)!
      expect(delivered.sessionID).toBe('ses_status')
      expect(delivered.delivery).toBe('queue')
      expect(delivered.text).toContain('Demo')
      expect(delivered.text).toContain('Task one')
      expect(delivered.text).toContain('W1')
      expect(delivered.resume).toBe(false)
    } finally {
      await fake.close()
    }
  })

  test('/omh review lists reviews and rejects bad URLs via synthetic message with resume: false (no model turn)', async () => {
    const { fake } = await setup({ tools: false })
    try {
      const omh = fake.commands.find(command => command.name === 'omh')!
      expect(omh.description).toContain('review')

      await omh.execute({ sessionID: 'ses_rev', prompt: { text: 'review' }, delivery: 'queue' })
      const listed = fake.synthetic.at(-1)!
      expect(listed.sessionID).toBe('ses_rev')
      expect(listed.text).toContain('no PR reviews yet')
      expect(listed.resume).toBe(false)

      await omh.execute({ sessionID: 'ses_rev', prompt: { text: 'review not-a-url' }, delivery: 'queue' })
      const bad = fake.synthetic.at(-1)!
      expect(bad.text).toContain('invalid PR URL')
      expect(bad.resume).toBe(false)
      expect(fake.prompts).toEqual([])
    } finally {
      await fake.close()
    }
  })

  test('when the background review ends, it sends a one-line notice with resume: false (never starts a model turn)', async () => {
    const { fake } = await setup({ tools: false })
    try {
      const omh = fake.commands.find(command => command.name === 'omh')!
      await omh.execute({ sessionID: 'ses_rev', prompt: { text: 'review https://github.com/a/b/pull/1' }, delivery: 'queue' })
      const last = () => fake.synthetic.at(-1)!
      for (let i = 0; i < 100 && !String(last()?.text).includes('PR #1 審查失敗：'); i++) await new Promise(r => setTimeout(r, 10))
      expect(last().text).toStartWith('PR #1 審查失敗：')
      expect(last().text).not.toContain('\n')
      expect(fake.synthetic.every(m => m.resume === false)).toBe(true)
      expect(fake.prompts).toEqual([])
    } finally {
      await fake.close()
    }
  })

  test('/omh review <number> opens/reports a saved review with resume: false and never starts a model turn', async () => {
    const { fake } = await setup({ tools: false })
    try {
      const omh = fake.commands.find(command => command.name === 'omh')!
      await omh.execute({ sessionID: 'ses_rev_num', prompt: { text: 'review 42' }, delivery: 'queue' })
      const last = fake.synthetic.at(-1)!
      expect(last.sessionID).toBe('ses_rev_num')
      expect(last.text).toContain('42')
      expect(last.resume).toBe(false)
      expect(fake.prompts).toEqual([])
    } finally {
      await fake.close()
    }
  })
})
