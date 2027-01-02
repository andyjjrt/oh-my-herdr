// Token counts per run (core/usage.ts), with the real scripts/omh-usage.py over session logs written to a
// temp folder. Only python3 runs; no agent, herdr or hc.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { finishRun, passGate, status } from '../actions'
import { Paths } from '../files'
import { rt } from '../runtime'
import { fakeHost, type FakeHost } from '../testing/fake-host'
import { markLead, recordUsage, short, usageLine, type LeadMark, type RunUsage } from '../usage'

const REPO = resolve(import.meta.dir, '../..')
const RUN = '20261210-work'
const OMH = '/work/.omh'
const T0 = Date.UTC(2026, 11, 10, 8)
const min = (n: number) => T0 + n * 60_000
const iso = (n: number) => new Date(min(n)).toISOString()
const prompt = (task: string, run = RUN) => `Your task is in ${OMH}/runs/${run}/${task}/brief.md: read it and do it. You own: a.ts.`

const claudeUser = (at: number, text: string) => ({ type: 'user', timestamp: iso(at), message: { role: 'user', content: text } })
const claude = (at: number, id: string, output: number, model = 'claude-sonnet-5-5') => ({
  type: 'assistant',
  timestamp: iso(at),
  requestId: `req-${id}`,
  message: { id, role: 'assistant', model, content: [], usage: { input_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: output } },
})
const pi = (at: number, output: number) => ({
  type: 'message',
  timestamp: iso(at),
  message: { role: 'assistant', model: 'deepseek', responseId: `r${at}`, usage: { input: 5, cacheRead: 50, cacheWrite: 0, output } },
})

let home: string
let h: FakeHost
let saved: Partial<typeof rt>
let pythonFails = false

const log = (path: string, lines: unknown[]) => {
  const full = join(home, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
  return full
}
const dispatched = (task: string, retries = 0) => h.files.set(`${OMH}/runs/${RUN}/${task}/dispatch.json`, JSON.stringify({ task, worker: 'w', dispatchedAt: T0, retries }))
const marks = (...ms: Array<Partial<LeadMark> & Pick<LeadMark, 'at' | 'mark'>>) =>
  h.files.set(`${OMH}/lead-marks.jsonl`, ms.map(m => JSON.stringify({ run: RUN, session: 'w1:p1', log: null, ...m })).join('\n') + '\n')
const phase = (u: RunUsage | null, name: string) => u!.phases.find(p => p.phase === name)!

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'omh-usage-'))
  pythonFails = false
  h = fakeHost({
    root: REPO,
    assets: { agents: {}, config: {} },
    env: { HOME: home },
    lead: { pane: 'w1:p1', session: null },
    now: min(1_000),
    process: (argv, init) => {
      if (argv[0] !== 'python3') return undefined
      if (pythonFails) return { exitCode: 1, stdout: '', stderr: 'Traceback\nboom' }
      const r = Bun.spawnSync([...argv], { stdin: Buffer.from(init?.stdin ?? '') })
      return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
    },
  })
  const task = (id: string) => ({ id, title: id, intent: 'implement', category: 'quick', owns: [`${id}.ts`], deps: [] })
  h.files.set(`${OMH}/runs/${RUN}/plan.json`, JSON.stringify({ goal: 'g', waves: [{ id: 1, gate: 'ok', tasks: [task('T1'), task('T2')] }, { id: 2, gate: 'ok', tasks: [task('T3')] }] }))
  saved = { $: rt.$, paths: rt.paths, cfg: rt.cfg }
  rt.$ = h
  rt.paths = new Paths('/work', OMH, RUN)
  rt.cfg = null
})

afterEach(() => {
  Object.assign(rt, saved)
  rmSync(home, { recursive: true, force: true })
})

describe('workers', () => {
  test('a response written as several lines counts once, and a reused worker is split by prompt', async () => {
    dispatched('T1')
    dispatched('T3')
    log('.claude/projects/p/a.jsonl', [
      claudeUser(1, prompt('T1')),
      claude(2, 'm1', 7),
      claude(2, 'm1', 7),
      claude(3, 'm2', 3),
      claudeUser(4, prompt('X', 'another-run')),
      claude(5, 'm3', 1_000),
      claudeUser(6, prompt('T3')),
      claude(7, 'm4', 20),
    ])
    const u = await recordUsage(RUN)
    expect(phase(u, 'wave 1').workers.T1).toEqual({ 'claude-sonnet-5-5': { input: 2, cache_read: 200, cache_write: 20, output: 10, responses: 2 } })
    expect(phase(u, 'wave 2').workers.T3!['claude-sonnet-5-5']!.output).toBe(20)
    expect(u!.total['claude-sonnet-5-5']!.output).toBe(30)
    expect(JSON.parse(h.files.get(`${OMH}/runs/${RUN}/usage.json`)!)).toEqual(u!)
  })

  test('senpi and agy logs count, also when hc wrapped the prompt', async () => {
    dispatched('T1')
    dispatched('T2')
    log('.senpi/agent/sessions/p/s.jsonl', [
      { type: 'message', timestamp: iso(1), message: { role: 'user', content: [{ type: 'text', text: `<hc from="t2">${prompt('T1')}</hc>` }] } },
      pi(2, 9),
    ])
    log('.gemini/antigravity-cli/brain/c/.system_generated/logs/transcript_full.jsonl', [
      { type: 'USER_INPUT', created_at: '2026-12-10T08:01:00Z', content: `<USER_REQUEST>\n<hc from="t2">${prompt('T2')}</hc>\n</USER_REQUEST>` },
      { type: 'PLANNER_RESPONSE', created_at: '2026-12-10T08:02:00.123456789Z', status: 'DONE', model: 'gemini', input_tokens: 4, cache_read_tokens: 40, output_tokens: 6 },
    ])
    const w = phase(await recordUsage(RUN), 'wave 1').workers
    expect(w.T1).toEqual({ deepseek: { input: 5, cache_read: 50, cache_write: 0, output: 9, responses: 1 } })
    expect(w.T2).toEqual({ gemini: { input: 4, cache_read: 40, cache_write: 0, output: 6, responses: 1 } })
  })

  test("a worker's own subagents count for its task, and a resumed copy does not count again", async () => {
    dispatched('T1')
    log('.claude/projects/p/a.jsonl', [claudeUser(1, prompt('T1')), claude(2, 'm1', 7)])
    log('.claude/projects/p/a/subagents/agent-1.jsonl', [claudeUser(3, 'look this up'), claude(4, 's1', 5, 'claude-haiku-5-5')])
    log('.claude/projects/p/b.jsonl', [claudeUser(1, prompt('T1')), claude(2, 'm1', 7), claude(9, 'm2', 1)])
    const t1 = phase(await recordUsage(RUN), 'wave 1').workers.T1!
    expect(t1['claude-sonnet-5-5']!.output).toBe(8)
    expect(t1['claude-haiku-5-5']!.output).toBe(5)
  })

  test('a prompt that is only quoted (in a lead\'s tool result, say) is not a task', async () => {
    dispatched('T1')
    log('.claude/projects/p/a.jsonl', [claudeUser(1, `the worker was told: ${prompt('T1')}`), claude(2, 'm1', 7)])
    expect(phase(await recordUsage(RUN), 'wave 1').workers.T1).toBeNull()
  })

  test('what has no log is unknown, not zero; so are missing attempts', async () => {
    dispatched('T1')
    dispatched('T2', 1)
    log('.claude/projects/p/a.jsonl', [claudeUser(1, prompt('T2')), claude(2, 'm1', 7)])
    const u = await recordUsage(RUN)
    expect(u!.unknown).toEqual(['T1', 'T2 (1 of 2 attempts)', 'lead'])
    expect(usageLine(u!)).toContain('Not counted: T1, T2 (1 of 2 attempts), lead.')
  })

  test('a count is kept when the agent has deleted its log since', async () => {
    dispatched('T1')
    const file = log('.claude/projects/p/a.jsonl', [claudeUser(1, prompt('T1')), claude(2, 'm1', 7)])
    await recordUsage(RUN)
    rmSync(file)
    const u = await recordUsage(RUN)
    expect(phase(u, 'wave 1').workers.T1!['claude-sonnet-5-5']!.output).toBe(7)
    expect(u!.unknown).not.toContain('T1')
  })
})

describe('the lead', () => {
  test('its tokens go to the milestone they led up to; another run\'s and later ones are left out', async () => {
    const lead = log('.claude/projects/p/lead.jsonl', [
      claude(1, 'a', 1_000), // before the other run's gate
      claude(3, 'b', 1),
      claude(5, 'c', 2),
      claude(7, 'd', 4),
      claude(9, 'e', 8),
      claude(11, 'f', 16),
      claude(13, 'g', 2_000), // after the last mark
    ])
    log('.claude/projects/p/lead/subagents/agent-1.jsonl', [claudeUser(6, 'explore'), claude(6, 's', 32)])
    marks(
      { at: min(2), mark: 'finished', run: 'another-run', log: lead },
      { at: min(4), mark: 'draft', log: lead },
      { at: min(5.5), mark: 'approved', log: lead },
      { at: min(8), mark: 'gate', wave: 1, log: lead },
      { at: min(10), mark: 'gate', wave: 2, log: lead },
      { at: min(12), mark: 'finished', log: lead },
    )
    const u = await recordUsage(RUN)
    const out = (p: string) => phase(u, p).lead!['claude-sonnet-5-5']!.output
    expect([out('planning'), out('wave 1'), out('wave 2'), out('finish')]).toEqual([3, 36, 8, 16])
    expect(u!.unknown).toEqual([])
  })

  test('a scout belongs to the milestone after it, also under its tagged id', async () => {
    const lead = log('.claude/projects/p/lead.jsonl', [claude(1, 'a', 1)])
    log('.senpi/agent/sessions/p/s.jsonl', [
      { type: 'message', timestamp: iso(2), message: { role: 'user', content: prompt('rab12-scout-auth', '_scout') } },
      pi(3, 9),
    ])
    marks({ at: min(2), mark: 'scout', run: null, task: 'rab12-scout-auth', log: lead }, { at: min(4), mark: 'draft', log: lead })
    expect(phase(await recordUsage(RUN), 'planning').workers['rab12-scout-auth']!.deepseek!.output).toBe(9)
  })

  test('a run that began before marks were kept has an unknown lead', async () => {
    const lead = log('.claude/projects/p/lead.jsonl', [claude(1, 'a', 1_000)])
    marks({ at: min(4), mark: 'gate', wave: 1, log: lead })
    const u = await recordUsage(RUN)
    expect(u!.total).toEqual({})
    expect(u!.unknown).toEqual(['lead'])
  })

  test('a host that does not know its transcript leaves the lead unknown', async () => {
    await markLead('draft', RUN)
    await markLead('finished', RUN)
    expect((await recordUsage(RUN))!.unknown).toEqual(['lead'])
  })
})

describe('in the run', () => {
  const close = (...ids: string[]) => ids.forEach(id => h.files.set(`${OMH}/runs/${RUN}/${id}/verified.json`, JSON.stringify({ at: T0, quality: 'ok' })))

  test('gate and finish say what was used, and status shows it', async () => {
    dispatched('T1')
    close('T1', 'T2', 'T3')
    const lead = log('.claude/projects/p/lead.jsonl', [claude(5, 'a', 4)])
    h.session.log = async () => lead
    log('.senpi/agent/sessions/p/s.jsonl', [{ type: 'message', timestamp: iso(1), message: { role: 'user', content: prompt('T1') } }, pi(2, 9)])
    marks({ at: min(0), mark: 'approved', log: lead })
    const gate = await passGate(1, undefined)
    expect(gate.text).toContain('Tokens of wave 1: claude-sonnet-5-5 11 in, 100 cached, 4 out; deepseek 5 in, 50 cached, 9 out.')
    await passGate(2, undefined)
    expect((await finishRun()).text).toContain('Tokens: ')
    expect((await status()).text).toContain('| wave 1 | T1 | deepseek | 5 | 50 | 0 | 9 |')
  })

  test('a failed count never fails the gate', async () => {
    close('T1', 'T2')
    pythonFails = true
    const gate = await passGate(1, undefined)
    expect(gate).toEqual({ ok: true, text: 'gate 1 passed. Wave 2 may start now.' })
    expect(h.logs.join('\n')).toContain('tokens not counted: boom')
  })
})

test('short numbers', () => {
  expect([999, 1_000, 99_949, 100_000, 999_499, 999_500, 4_047_360, 150_124_894].map(short)).toEqual(['999', '1.0k', '99.9k', '100k', '999k', '1.0M', '4.0M', '150M'])
})

test('the script only reads', () => {
  const src = readFileSync(join(REPO, 'skills/oh-my-herdr/scripts/omh-usage.py'), 'utf8')
  expect([...src.matchAll(/open\([^)]*\)/g)].map(m => m[0])).toEqual(['open(path, "rb")'])
})
