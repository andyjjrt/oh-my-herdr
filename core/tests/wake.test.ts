// What wakes the lead and when, on a fake host with a hand-driven clock. Each case here was a missed
// wake-up, a false alarm or a late one in a real run.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { backgroundLine, blockedReport } from '../diagnose'
import { Paths } from '../files'
import type { HttpResponse } from '../host'
import { dropWorker, feed, flushWake, GRACE_MS, optionsOf, recheck, reconcile, rt, stopWatcher } from '../runtime'
import { newWorker } from '../settle'
import { subagentPane } from '../subagent'
import { fakeHost, type FakeHost } from '../testing/fake-host'
import type { OmhPhase, OmhWorker } from '../types'

const OMH = '/work/.omh'
const RUN = '20261212-x'
const KEYS = ['$', 'paths', 'cfg', 'options', 'timers', 'queues', 'wakeTimer', 'wakeGuards', 'scoutKey', 'stallRechecked'] as const

// agy 1.5.29, back at its prompt with two commands in the background (read off a live pane).
const AGY_WAITING = [
  '  I am waiting for cargo clippy and docker build to finish.',
  '────────────────────────────',
  '>',
  '────────────────────────────',
  '  ● [15:46:54] cd /w && cargo ... running',
  '  ● [15:46:20] cd /w && timeou... running',
  '────────────────────────────',
  '? for shortcuts            auto · Gemini 4 Neon · medium · 2 task(s) · /tasks',
].join('\n')
const AGY_IDLE = AGY_WAITING.replace(' · 2 task(s) · /tasks', '')
const AGY_RULES = ['· \\d+ task\\(s\\)']

let now = 0
let timers: { at: number; fn: () => void; off: boolean }[] = []
let screen = ''
let live = 'done'
let busy = false
let files: Map<string, string>
let host: FakeHost
let saved: Record<string, unknown>

const settle = async () => {
  for (let i = 0; i < 400; i++) await Promise.resolve()
}
/** Move the clock, firing what comes due in order. */
async function advance(ms: number): Promise<void> {
  const end = now + ms
  await settle()
  for (;;) {
    const next = timers.filter(t => !t.off && t.at <= end).sort((a, b) => a.at - b.at)[0]
    if (!next) break
    now = Math.max(now, next.at)
    next.off = true
    next.fn()
    await settle()
  }
  now = end
}
/** Resolves to false when `p` never settles: a queue waiting for itself. */
async function settles(p: Promise<unknown>): Promise<boolean> {
  let done = false
  void p.then(() => (done = true))
  await settle()
  return done
}

const worker = (name: string, run: string, phase: OmhPhase = 'running'): OmhWorker => ({
  ...newWorker({ name, pane: `p:${name}`, profile: 'p', family: 'f', agent: 'agy' }), task: name, run, phase, sawWorking: true, dispatchedAt: 1,
})
const put = async (...ws: OmhWorker[]) => {
  for (const w of ws) files.set(`${OMH}/runs/${w.run}/${w.task}/dispatch.json`, JSON.stringify({ task: w.task, worker: w.name, profile: 'p', outcome: null }))
  await host.state.workers.set(() => Object.fromEntries(ws.map(w => [w.name, w])))
}
const status = (name: string, s: string) => feed(name, { kind: 'status', status: s, at: now })
const report = (run: string, task: string, text = 'STATUS: DONE\nreport') => files.set(`${OMH}/runs/${run}/${task}/result.md`, text)
const phase = async (name: string) => (await host.state.workers.get())[name]!.phase
const sent = () => host.prompts.map(p => p.text)

beforeEach(() => {
  now = 1_000_000
  timers = []
  screen = ''
  live = 'done'
  busy = false
  saved = Object.fromEntries(KEYS.map(k => [k, rt[k]]))
  const task = (id: string) => ({ id, title: id, intent: 'implement', category: 'deep', owns: [`${id}.ts`], deps: [] })
  files = new Map([
    [`${OMH}/current-run`, `${RUN}\n`],
    [`${OMH}/runs/${RUN}/plan.json`, JSON.stringify({ goal: 'g', waves: [{ id: 1, gate: 'g', tasks: [task('a'), task('b')] }] })],
  ])
  host = fakeHost({
    files,
    process: argv => {
      if (argv[0] !== 'herdr') return undefined
      if (argv[1] === 'pane' && argv[2] === 'read') return { exitCode: 0, stdout: screen, stderr: '' }
      return { exitCode: 0, stdout: JSON.stringify({ result: { agent: { agent_status: live } } }), stderr: '' }
    },
  })
  host.clock.now = async () => now
  host.clock.after = (ms, fn) => {
    const t = { at: now + ms, fn, off: false }
    timers.push(t)
    return { cancel: () => void (t.off = true) }
  }
  host.session.busy = async () => busy
  Object.assign(rt, {
    $: host, paths: new Paths('/work', OMH), options: optionsOf({}), timers: new Map(), queues: new Map(), wakeTimer: null, wakeGuards: new Map(), scoutKey: '', stallRechecked: new Set(),
    cfg: { agents: { agy: { name: 'agy', launch: 'herdr-kind', bin: 'agy', background: AGY_RULES } }, profiles: {}, categories: { deep: { profiles: [], preamble: null } } },
  })
})
afterEach(() => void Object.assign(rt, saved))

describe('a dialog after the worker already wrote a draft result.md', () => {
  test('wakes the lead, does not jam the worker\'s queue, and the scouts still settle', async () => {
    await put(worker('scout-a', '_scout'), worker('scout-b', '_scout'))
    report('_scout', 'scout-a', 'draft')
    expect(await settles(status('scout-a', 'blocked'))).toBe(true)
    await advance(2_000)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('**blocked**')
    expect(await settles(status('scout-a', 'working'))).toBe(true)
    expect(await phase('scout-a')).toBe('running')
    await status('scout-a', 'done')
    report('_scout', 'scout-b')
    await status('scout-b', 'done')
    await advance(2_000)
    expect(sent()).toHaveLength(2)
    expect(sent()[1]).toContain('Scouts are back')
  })

  test('a result that lands while the alert is being diagnosed finishes the task', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    await status('a', 'done')
    // Written between the state step and the diagnosis, which reads the screen first.
    const run = host.process.run
    host.process.run = async (argv, init) => {
      if (argv[1] === 'pane' && argv[2] === 'read' && argv.at(-1) === '80') report(RUN, 'a')
      return run(argv, init)
    }
    await advance(GRACE_MS + 1_000)
    expect(await phase('a')).toBe('finished')
    expect(await settles(recheck('a'))).toBe(true)
  })
})

describe('an agent back at its prompt while its own background commands run', () => {
  test('the footer is read from the last lines only, and an idle screen does not match', () => {
    expect(backgroundLine(AGY_WAITING, AGY_RULES)).toContain('2 task(s)')
    expect(backgroundLine(AGY_IDLE, AGY_RULES)).toBe(null)
    expect(backgroundLine(`${AGY_WAITING}\nx\ny\nz`, AGY_RULES)).toBe(null)
    expect(backgroundLine(AGY_WAITING, undefined)).toBe(null)
  })

  test('is not idle-no-result; it alerts once the commands are gone without a report', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    screen = AGY_WAITING
    await status('a', 'done')
    await advance(5 * 60_000)
    expect(await phase('a')).toBe('checking')
    expect(sent()).toEqual([])
    screen = AGY_IDLE
    await advance(60_000)
    expect(await phase('a')).toBe('idle-no-result')
    expect(sent()).toHaveLength(1)
  })

  test('one that never ends still reaches the lead after the limit, named for what it is', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    screen = AGY_WAITING
    await status('a', 'done')
    await advance(11 * 60_000)
    expect(await phase('a')).toBe('idle-no-result')
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('**background-running**')
    expect(sent()[0]).toContain('hung test')
  })
})

describe('waves', () => {
  test('a draft result.md of a worker still running does not settle the wave', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    report(RUN, 'a')
    report(RUN, 'b')
    await status('b', 'done')
    await advance(2_000)
    expect(sent()).toEqual([])
    await status('a', 'done')
    await advance(2_000)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('has settled')
  })

  test('a task sent out again that comes back in the same state wakes the lead again', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    for (const t of ['a', 'b']) {
      report(RUN, t)
      await status(t, 'done')
    }
    await advance(2_000)
    expect(sent()).toHaveLength(1)
    files.delete(`${OMH}/runs/${RUN}/a/result.md`)
    await feed('a', { kind: 'dispatch', at: now, task: 'a', run: RUN })
    await status('a', 'working')
    report(RUN, 'a')
    await status('a', 'done')
    await advance(2_000)
    expect(sent()).toHaveLength(2)
  })

  test('a BLOCKED report wakes the lead while the rest of the wave runs; a DONE one waits for the wave', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    report(RUN, 'a', 'STATUS: BLOCKED the trait cannot be implemented\n\n...')
    await status('a', 'done')
    await advance(2_000)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('the trait cannot be implemented')
    report(RUN, 'b')
    await status('b', 'done')
    await advance(2_000)
    expect(sent()).toHaveLength(2)
    expect(sent()[1]).toContain('has settled')
  })

  test('blockedReport reads the status line, or a heading when there is none', () => {
    expect(blockedReport('STATUS: BLOCKED no access')).toContain('no access')
    expect(blockedReport('**STATUS:** BLOCKED no access')).toContain('no access')
    expect(blockedReport('# LLM Client Report — BLOCKED on Frozen Contract\n')).toContain('Frozen Contract')
    expect(blockedReport('STATUS: DONE\n# Handling of BLOCKED workers')).toBe(null)
    expect(blockedReport('# Report\nRequests are blocked by the gate.')).toBe(null)
  })
})

describe('while the lead is in its own turn', () => {
  test('a wake-up waits for the end of the turn and is dropped when it is old news by then', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    busy = true
    for (const t of ['a', 'b']) {
      report(RUN, t)
      await status(t, 'done')
    }
    await advance(60_000)
    expect(sent()).toEqual([])
    // The lead verified the wave and passed its gate in the same turn.
    files.set(`${OMH}/runs/${RUN}/gates.json`, JSON.stringify({ passed: [1] }))
    busy = false
    await flushWake()
    await advance(10_000)
    expect(sent()).toEqual([])
  })

  test('one still true is sent right after the turn, once', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    busy = true
    for (const t of ['a', 'b']) {
      report(RUN, t)
      await status(t, 'done')
    }
    await advance(60_000)
    busy = false
    await flushWake()
    await advance(1_600)
    expect(sent()).toHaveLength(1)
    await advance(60_000)
    expect(sent()).toHaveLength(1)
  })

  test('even if the end of the turn is never announced', async () => {
    await put(worker('a', RUN), worker('b', RUN))
    busy = true
    for (const t of ['a', 'b']) {
      report(RUN, t)
      await status(t, 'done')
    }
    await advance(60_000)
    busy = false
    await advance(6_000)
    expect(sent()).toHaveLength(1)
  })
})

describe('blocked_check', () => {
  const URL = 'http://127.0.0.1:8787/v1/systemone'
  const SECRET_SCREEN = 'SECRET_SCREEN_PAYLOAD_999\nAllow running bash?'
  const jevOk = (noul: number): HttpResponse => ({
    status: 200,
    ok: true,
    text: JSON.stringify({ answers: { needs_attention: { type: 'noul', noul } } }),
  })
  const enableCheck = (overrides: Partial<{ enabled: boolean; url: string; model: string; falseAlarmBelow: number }> = {}) => {
    rt.cfg = {
      ...(rt.cfg as NonNullable<typeof rt.cfg>),
      blockedCheck: { enabled: true, url: URL, model: 'jev-latest', falseAlarmBelow: 0.1, ...overrides },
    }
  }
  const blockedEvents = () =>
    (files.get(`${OMH}/events.jsonl`) ?? '')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as Record<string, unknown>)
      .filter(e => e.event === 'blocked_check')
  const notifies = () => host.calls.filter(c => c[0] === 'herdr' && c[1] === 'notify')
  const outcomeOf = (task: string) =>
    (JSON.parse(files.get(`${OMH}/runs/${RUN}/${task}/dispatch.json`) ?? '{}') as { outcome?: string | null }).outcome ?? null

  afterEach(() => {
    for (const name of [...rt.watchers.keys()]) stopWatcher(name)
  })

  test('disabled means no HTTP call and today\'s alert fires', async () => {
    let httpCalls = 0
    host.http.fetch = async () => {
      httpCalls++
      return jevOk(0.01)
    }
    screen = SECRET_SCREEN
    await put(worker('a', RUN), worker('b', RUN))
    await status('a', 'blocked')
    await advance(2_000)
    expect(httpCalls).toBe(0)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('**blocked**')
  })

  test('high probability, threshold boundary, http error, and timeout each alert once', async () => {
    for (const scenario of [
      { name: 'high', fetch: async () => jevOk(0.85), result: 'raised' },
      { name: 'equal', fetch: async () => jevOk(0.1), result: 'raised' },
      { name: 'http429', fetch: async () => ({ status: 429, ok: false, text: 'rate limited' }), result: 'error' },
    ]) {
      enableCheck()
      screen = SECRET_SCREEN
      host.http.fetch = scenario.fetch
      host.prompts.length = 0
      files.delete(`${OMH}/events.jsonl`)
      await put(worker('a', RUN), worker('b', RUN))
      await status('a', 'blocked')
      await advance(2_000)
      expect(sent()).toHaveLength(1)
      expect(sent()[0]).toContain('**blocked**')
      expect((await host.state.workers.get()).a!.blockedHold ?? null).toBeNull()
      const evs = blockedEvents()
      expect(evs).toHaveLength(1)
      expect(evs[0]!.result).toBe(scenario.result)
      expect(files.get(`${OMH}/events.jsonl`) ?? '').not.toContain('SECRET_SCREEN_PAYLOAD_999')
      // Advancing further must not alert a second time.
      await advance(120_000)
      expect(sent()).toHaveLength(1)
    }
  })

  test('a never-answering Jev times out after 2 s, frees the queue, and alerts once', async () => {
    enableCheck()
    screen = SECRET_SCREEN
    host.http.fetch = () => new Promise<HttpResponse>(() => {})
    await put(worker('a', RUN), worker('b', RUN))
    const p = status('a', 'blocked')
    await settle()
    // Hold is already present while Jev is pending.
    expect((await host.state.workers.get()).a!.blockedHold).toMatchObject({ checks: 0, nextAt: now + 30_000 })
    await advance(1_999)
    expect(sent()).toEqual([])
    await advance(1)
    expect(await settles(p)).toBe(true)
    await advance(2_000)
    expect(sent()).toHaveLength(1)
    expect(blockedEvents()[0]).toMatchObject({ check: 0, result: 'error', reason: 'timeout' })
    // Queue is free: subsequent status updates settle immediately.
    expect(await settles(status('a', 'working'))).toBe(true)
    expect(await phase('a')).toBe('running')
  })

  test('low probability stays silent, then working clears hold and logs recovered without waking', async () => {
    enableCheck()
    screen = SECRET_SCREEN
    host.http.fetch = async () => jevOk(0.02)
    await put(worker('a', RUN), worker('b', RUN))
    await status('a', 'blocked')
    await advance(2_000)
    expect(sent()).toEqual([])
    expect(notifies()).toEqual([])
    expect(outcomeOf('a')).toBeNull()
    expect((await host.state.workers.get()).a!.diagnosis).toBeNull()
    expect((await host.state.workers.get()).a!.blockedHold).toMatchObject({ checks: 0, nextAt: now - 2_000 + 30_000 })

    // Even if b finishes, the wave does not settle while a is held in blocked.
    report(RUN, 'b')
    await status('b', 'done')
    await advance(2_000)
    expect(sent()).toEqual([])

    await status('a', 'working')
    await advance(60_000)
    expect(await phase('a')).toBe('running')
    expect((await host.state.workers.get()).a!.blockedHold ?? null).toBeNull()
    expect(sent()).toEqual([])
    expect(notifies()).toEqual([])
    expect(blockedEvents().map(e => e.result)).toEqual(['held', 'recovered'])
    expect(files.get(`${OMH}/events.jsonl`) ?? '').not.toContain('SECRET_SCREEN_PAYLOAD_999')
  })

  test('persistent low probability alerts exactly once after the third re-check and not before', async () => {
    enableCheck()
    screen = SECRET_SCREEN
    live = 'blocked'
    let httpCalls = 0
    host.http.fetch = async () => {
      httpCalls++
      return jevOk(0.01)
    }
    await put(worker('a', RUN), worker('b', RUN))
    await status('a', 'blocked')
    expect(httpCalls).toBe(1) // check 0

    await advance(29_000)
    expect(sent()).toEqual([])
    await advance(1_000) // 30s: re-check 1
    expect(httpCalls).toBe(2)
    expect(sent()).toEqual([])

    await advance(30_000) // 60s: re-check 2
    expect(httpCalls).toBe(3)
    expect(sent()).toEqual([])

    await advance(29_000) // 89s: still silent
    expect(sent()).toEqual([])

    await advance(3_000) // 90s: re-check 3 raises + 1.5s wake delay
    expect(httpCalls).toBe(3) // 3rd re-check skips the final Jev question
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('**blocked**')
    expect((await host.state.workers.get()).a!.blockedHold ?? null).toBeNull()
    expect(blockedEvents().map(e => [e.check, e.result])).toEqual([
      [0, 'held'],
      [1, 'held'],
      [2, 'held'],
      [3, 'raised'],
    ])

    await advance(120_000)
    expect(sent()).toHaveLength(1)
  })

  test('live status done with result.md at re-check settles normally without blocked alert', async () => {
    enableCheck()
    screen = SECRET_SCREEN
    host.http.fetch = async () => jevOk(0.01)
    await put(worker('a', RUN), worker('b', RUN))
    report(RUN, 'b')
    await status('b', 'done')
    await status('a', 'blocked')
    await advance(10_000)
    expect(sent()).toEqual([])

    live = 'done'
    report(RUN, 'a')
    await advance(25_000) // 30s re-check + wake delay
    expect(await phase('a')).toBe('finished')
    expect((await host.state.workers.get()).a!.blockedHold ?? null).toBeNull()
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('has settled')
    expect(blockedEvents().map(e => e.result)).toEqual(['held', 'recovered'])
  })

  test('re-dispatch while Jev is pending drops the stale answer', async () => {
    enableCheck()
    screen = SECRET_SCREEN
    let resolveFetch!: (res: HttpResponse) => void
    host.http.fetch = () => new Promise<HttpResponse>(r => (resolveFetch = r))
    await put(worker('a', RUN), worker('b', RUN))
    const p = status('a', 'blocked')
    await settle()
    // Simulate re-dispatch overwriting state while Jev is still in flight.
    await host.state.workers.set(all => ({
      ...all,
      a: { ...all.a!, phase: 'dispatched', task: 'a', dispatchedAt: now + 500, blockedHold: null },
    }))
    resolveFetch(jevOk(0.99))
    await p
    await advance(5_000)
    expect(await phase('a')).toBe('dispatched')
    expect(sent()).toEqual([])
    expect(blockedEvents()).toEqual([])
  })

  test('teardown while Jev is pending drops the stale answer and does not resurrect the worker', async () => {
    enableCheck()
    screen = SECRET_SCREEN
    let resolveFetch!: (res: HttpResponse) => void
    host.http.fetch = () => new Promise<HttpResponse>(r => (resolveFetch = r))
    await put(worker('a', RUN), worker('b', RUN))
    const p = status('a', 'blocked')
    await settle()
    stopWatcher('a')
    await dropWorker('a')
    resolveFetch(jevOk(0.99))
    await p
    await advance(5_000)
    expect((await host.state.workers.get()).a).toBeUndefined()
    expect(sent()).toEqual([])
  })

  test('stale timer after re-dispatch does nothing', async () => {
    enableCheck()
    screen = SECRET_SCREEN
    live = 'blocked'
    host.http.fetch = async () => jevOk(0.01)
    await put(worker('a', RUN), worker('b', RUN))
    await status('a', 'blocked')
    // Capture the armed timer callback before re-dispatching.
    const armed = timers.find(t => !t.off)!
    await feed('a', { kind: 'dispatch', at: now + 100, task: 'a', run: RUN })
    expect(armed.off).toBe(true)
    // Even if invoked directly, mismatched dispatchedAt makes it a no-op.
    armed.fn()
    await advance(5_000)
    expect(await phase('a')).toBe('dispatched')
    expect(sent()).toEqual([])
  })

  test('reload re-arms future and past-due holds, and alerts if disabled meanwhile', async () => {
    // 1. Future hold re-armed across reload.
    enableCheck()
    screen = SECRET_SCREEN
    live = 'blocked'
    host.http.fetch = async () => jevOk(0.01)
    files.set(`${OMH}/agents/a.json`, JSON.stringify({ name: 'a', pane: 'p:a', profile: 'p', family: 'f', agent: 'agy', run: RUN, task: 'a', cwd: '/work' }))
    await put({ ...worker('a', RUN, 'blocked'), blockedHold: { id: 'h', checks: 2, nextAt: now + 15_000 } })
    await reconcile()
    await advance(14_000)
    expect(sent()).toEqual([])
    await advance(3_000) // fires at 15s (re-check 3 -> raises) + 1.5s wake
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toContain('**blocked**')

    // 2. Past-due hold fires at once on reload.
    host.prompts.length = 0
    await put({ ...worker('a', RUN, 'blocked'), blockedHold: { id: 'h', checks: 2, nextAt: now - 5_000 } })
    await reconcile()
    await advance(2_000)
    expect(sent()).toHaveLength(1)

    // 3. Disabled before reload: held worker is alerted immediately instead of staying silent.
    host.prompts.length = 0
    enableCheck({ enabled: false })
    await put({ ...worker('a', RUN, 'blocked'), blockedHold: { id: 'h', checks: 0, nextAt: now + 20_000 } })
    await reconcile()
    await advance(2_000)
    expect(sent()).toHaveLength(1)
    expect((await host.state.workers.get()).a!.blockedHold ?? null).toBeNull()
  })

  test('a judgement that fails half way is picked up by the re-check instead of staying silent', async () => {
    let calls = 0
    host.http.fetch = async () => {
      calls++
      return { status: 200, ok: true, text: JSON.stringify({ answers: { needs_attention: { type: 'noul', noul: 0.99 } } }) }
    }
    Object.assign(rt.cfg!, { blockedCheck: { enabled: true, url: 'http://localhost:1/v1/systemone', model: 'm', falseAlarmBelow: 0.1 } })
    screen = 'Run this command?'
    live = 'blocked'
    await put(worker('a', RUN), worker('b', RUN))
    const quota = host.state.quota.get
    const profiles = rt.cfg!.profiles
    Object.assign(rt.cfg!, { profiles: { p: { agent: 'agy', family: 'f', args: [], quota: null } }, quota: { enabled: true, threshold: 95, cacheSeconds: 1, onUnknown: 'allow', providers: {} } })
    host.state.quota.get = async () => {
      throw new Error('boom')
    }
    await status('a', 'blocked')
    await advance(2_000)
    expect(sent()).toHaveLength(0)
    host.state.quota.get = quota
    Object.assign(rt.cfg!, { profiles })
    await advance(32_000)
    expect(calls).toBe(2)
    expect(sent()).toHaveLength(1)
    expect((await host.state.workers.get()).a!.blockedHold ?? null).toBe(null)
  })

  const jev = (noul: () => number) => {
    const n = { calls: 0 }
    host.http.fetch = async () => {
      n.calls++
      return { status: 200, ok: true, text: JSON.stringify({ answers: { needs_attention: { type: 'noul', noul: noul() } } }) }
    }
    return n
  }
  const check = (enabled: boolean) => ({ enabled, url: 'http://localhost:1/v1/systemone', model: 'm', falseAlarmBelow: 0.1 })

  for (const at of [1, 2, 3]) {
    test(`an alert that cannot be queued at re-check ${at} is raised by the next one`, async () => {
      Object.assign(rt.cfg!, { blockedCheck: check(true) })
      let noul = 0.01
      jev(() => noul)
      screen = 'Run this command?'
      live = 'blocked'
      await put(worker('a', RUN), worker('b', RUN))
      await status('a', 'blocked')
      await advance(30_000 * at - 1_000)
      noul = 0.99
      const set = host.state.wake.set
      host.state.wake.set = async () => {
        throw new Error('down')
      }
      await advance(2_000)
      expect((await host.state.workers.get()).a!.blockedHold ?? null).not.toBe(null)
      host.state.wake.set = set
      await advance(35_000)
      expect(sent()).toHaveLength(1)
      expect((await host.state.workers.get()).a!.blockedHold ?? null).toBe(null)
      await advance(120_000)
      expect(sent()).toHaveLength(1)
    })
  }

  test('a late timer of an earlier blocked episode does not count against a new one', async () => {
    Object.assign(rt.cfg!, { blockedCheck: check(true) })
    const n = jev(() => 0.01)
    screen = 'working'
    live = 'blocked'
    await put(worker('a', RUN), worker('b', RUN))
    const armed = timers.length
    await status('a', 'blocked')
    const old = timers.slice(armed).filter(t => !t.off)
    await status('a', 'working')
    await status('a', 'blocked')
    expect(n.calls).toBe(2)
    for (const t of old) t.fn()
    await settle()
    expect(n.calls).toBe(2)
    expect((await host.state.workers.get()).a!.blockedHold!.checks).toBe(0)
    expect(rt.timers.has('blocked:a')).toBe(true)
  })

  for (const to of [true, false]) {
    test(`turning the check ${to ? 'on' : 'off'} while the worker turns blocked still alerts once`, async () => {
      Object.assign(rt.cfg!, { blockedCheck: check(!to) })
      const n = jev(() => 0.01)
      screen = 'Run this command?'
      live = 'blocked'
      await put(worker('a', RUN), worker('b', RUN))
      const set = host.state.workers.set
      host.state.workers.set = async fn => {
        const out = await set(fn)
        if ((await host.state.workers.get()).a?.phase === 'blocked') Object.assign(rt.cfg!, { blockedCheck: check(to) })
        return out
      }
      await status('a', 'blocked')
      await advance(120_000)
      expect(n.calls).toBe(0)
      expect(sent()).toHaveLength(1)
      expect((await host.state.workers.get()).a!.blockedHold ?? null).toBe(null)
    })
  }

  test('subagents never call Jev and alert immediately', async () => {
    enableCheck()
    let httpCalls = 0
    host.http.fetch = async () => {
      httpCalls++
      return jevOk(0.01)
    }
    const sub: OmhWorker = {
      ...newWorker({ name: 'sub1', pane: subagentPane('ag-1'), profile: 'p', family: 'f', agent: 'subagent' }),
      task: 'a',
      run: RUN,
      phase: 'running',
      sawWorking: true,
      dispatchedAt: 1,
    }
    await put(sub, worker('b', RUN))
    await status('sub1', 'blocked')
    await advance(2_000)
    expect(httpCalls).toBe(0)
    expect(sent()).toHaveLength(1)
    expect((await host.state.workers.get()).sub1!.blockedHold ?? null).toBeNull()
  })

  test('recheck on a held worker works without deadlocking', async () => {
    enableCheck()
    screen = SECRET_SCREEN
    live = 'blocked'
    host.http.fetch = async () => jevOk(0.01)
    await put(worker('a', RUN), worker('b', RUN))
    await status('a', 'blocked')
    expect(await settles(recheck('a'))).toBe(true)
    expect((await host.state.workers.get()).a!.blockedHold).not.toBeNull()

    live = 'working'
    expect(await settles(recheck('a'))).toBe(true)
    expect(await phase('a')).toBe('running')
    expect((await host.state.workers.get()).a!.blockedHold ?? null).toBeNull()
  })
})
