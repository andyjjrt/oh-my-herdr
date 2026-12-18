// Tests for blocked_check config normalization/problems, the Jev HTTP client, and /omh check.

import { describe, expect, test } from 'bun:test'

import { check } from '../actions'
import {
  askBlocked,
  BLOCKED_CHECK_TIMEOUT_MS,
  BLOCKED_CHECK_URL,
  BLOCKED_RECHECK_MS,
  BLOCKED_RECHECKS,
  blockedCheckRequest,
  blockedCheckUrlProblem,
  isFalseAlarm,
  parseBlockedAnswer,
} from '../blocked-check'
import { type BlockedCheckConfig, configProblems, normalizeConfig } from '../config'
import { Paths } from '../files'
import type { Engine, HttpInit, HttpResponse } from '../host'
import { optionsOf, rt } from '../runtime'
import { fakeHost } from '../testing/fake-host'

const DEFAULT_CFG: BlockedCheckConfig = {
  enabled: true,
  url: BLOCKED_CHECK_URL,
  model: 'jev-latest',
  falseAlarmBelow: 0.1,
}

const okJson = (noul: number): HttpResponse => ({
  status: 200,
  ok: true,
  text: JSON.stringify({ answers: { needs_attention: { type: 'noul', noul } } }),
})

function controllableClock() {
  const scheduled: Array<{ ms: number; fn: () => void; cancelled: boolean }> = []
  const clock: Engine['clock'] = {
    now: async () => Date.UTC(2026, 11, 15),
    after: (ms, fn) => {
      const entry = { ms, fn, cancelled: false }
      scheduled.push(entry)
      return {
        cancel() {
          entry.cancelled = true
        },
      }
    },
    every: () => ({ cancel() {} }),
  }
  const fireAll = () => {
    for (const s of scheduled) if (!s.cancelled) s.fn()
  }
  return { clock, scheduled, fireAll }
}

describe('blockedCheckUrlProblem', () => {
  test('accepts https URLs and loopback http URLs', () => {
    expect(blockedCheckUrlProblem(BLOCKED_CHECK_URL)).toBeNull()
    expect(blockedCheckUrlProblem('https://example.com:8443/v1/check')).toBeNull()
    expect(blockedCheckUrlProblem('http://localhost:8787/v1')).toBeNull()
    expect(blockedCheckUrlProblem('http://127.0.0.1:8787')).toBeNull()
    expect(blockedCheckUrlProblem('http://[::1]:8787/v1')).toBeNull()
  })

  test('rejects non-strings, non-local http, credentials and malformed URLs', () => {
    expect(blockedCheckUrlProblem(null)).not.toBeNull()
    expect(blockedCheckUrlProblem(42)).not.toBeNull()
    expect(blockedCheckUrlProblem('')).not.toBeNull()
    expect(blockedCheckUrlProblem('http://api.typesafe.ai/v1/systemone')).not.toBeNull()
    expect(blockedCheckUrlProblem('http://localhost.evil.com/v1')).not.toBeNull()
    expect(blockedCheckUrlProblem('https://user:pass@api.typesafe.ai/v1/systemone')).not.toBeNull()
    expect(blockedCheckUrlProblem('https://user@api.typesafe.ai/v1/systemone')).not.toBeNull()
    expect(blockedCheckUrlProblem('ftp://api.typesafe.ai/v1')).not.toBeNull()
    expect(blockedCheckUrlProblem('https://api.typesafe.ai:99999/v1')).not.toBeNull()
    expect(blockedCheckUrlProblem('https://api.typesafe.ai/v1 bad')).not.toBeNull()
  })
})

describe('blockedCheckRequest and parseBlockedAnswer', () => {
  test('sends only the last 40 non-empty lines and required instruction cues', () => {
    const lines: string[] = []
    for (let i = 1; i <= 50; i++) {
      lines.push(`line-${i}`)
      lines.push('   ')
    }
    const req = blockedCheckRequest(DEFAULT_CFG, { agent: 'claude', screen: lines.join('\n') })
    expect(req.model).toBe('jev-latest')
    const state = req.state as { agent: string; screen: string }
    expect(state.agent).toBe('claude')
    const sent = state.screen.split('\n')
    expect(sent).toHaveLength(40)
    expect(sent[0]).toBe('line-11')
    expect(sent[39]).toBe('line-50')

    const q = (req.questions as { needs_attention: { type: string; instructions: string } }).needs_attention
    expect(q.type).toBe('noul')
    expect(q.instructions).toContain('data')
    expect(q.instructions).toContain('bottom')
  })

  test('parses valid 0..1 probabilities and rejects bad JSON, missing or out-of-range values', () => {
    expect(parseBlockedAnswer(okJson(0).text)).toEqual({ ok: true, probability: 0 })
    expect(parseBlockedAnswer(okJson(0.99).text)).toEqual({ ok: true, probability: 0.99 })
    expect(parseBlockedAnswer(okJson(1).text)).toEqual({ ok: true, probability: 1 })

    expect(parseBlockedAnswer('{not json')).toEqual({ ok: false, reason: 'invalid json' })
    expect(parseBlockedAnswer('{}')).toEqual({ ok: false, reason: 'missing answer' })
    expect(parseBlockedAnswer(JSON.stringify({ answers: {} }))).toEqual({ ok: false, reason: 'missing answer' })
    expect(parseBlockedAnswer(JSON.stringify({ answers: { needs_attention: { type: 'noul' } } }))).toEqual({ ok: false, reason: 'missing answer' })

    for (const bad of ['0.5', null, -0.01, 1.01, true, {}]) {
      const r = parseBlockedAnswer(JSON.stringify({ answers: { needs_attention: { type: 'noul', noul: bad } } }))
      expect(r.ok).toBe(false)
    }
  })

  test('isFalseAlarm requires ok and probability strictly below a valid threshold', () => {
    expect(isFalseAlarm({ ok: true, probability: 0.09 }, DEFAULT_CFG)).toBe(true)
    expect(isFalseAlarm({ ok: true, probability: 0.1 }, DEFAULT_CFG)).toBe(false)
    expect(isFalseAlarm({ ok: true, probability: 0.5 }, DEFAULT_CFG)).toBe(false)
    expect(isFalseAlarm({ ok: false, reason: 'timeout' }, DEFAULT_CFG)).toBe(false)
    expect(isFalseAlarm({ ok: true, probability: 0 }, { ...DEFAULT_CFG, falseAlarmBelow: 0 })).toBe(false)
    expect(isFalseAlarm({ ok: true, probability: 0.01 }, { ...DEFAULT_CFG, falseAlarmBelow: Number.NaN })).toBe(false)
    expect(isFalseAlarm({ ok: true, probability: 0.01 }, { ...DEFAULT_CFG, falseAlarmBelow: 1.5 })).toBe(false)
    expect(isFalseAlarm({ ok: true, probability: 0.01 }, { ...DEFAULT_CFG, falseAlarmBelow: '0.5' as unknown as number })).toBe(false)
  })
})

describe('askBlocked', () => {
  test('exports expected timing constants', () => {
    expect(BLOCKED_CHECK_TIMEOUT_MS).toBe(2_000)
    expect(BLOCKED_RECHECK_MS).toBe(30_000)
    expect(BLOCKED_RECHECKS).toBe(3)
  })

  test('sends POST with JSON body and Authorization header when key is set, and cancels timer on success', async () => {
    const calls: Array<{ url: string; init?: HttpInit }> = []
    const { clock, scheduled } = controllableClock()
    const base = fakeHost({
      env: { TYPESAFE_API_KEY: 'ts_secret_123' },
      http: async (url, init) => {
        calls.push({ url, init })
        return okJson(0.85)
      },
    })
    const answer = await askBlocked({ env: base.env, http: base.http, clock }, DEFAULT_CFG, { agent: 'claude', screen: 'Allow bash?' })
    expect(answer).toEqual({ ok: true, probability: 0.85 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(BLOCKED_CHECK_URL)
    expect(calls[0]!.init?.method).toBe('POST')
    expect(calls[0]!.init?.headers).toEqual({
      'content-type': 'application/json',
      Authorization: 'Bearer ts_secret_123',
    })
    const parsed = JSON.parse(calls[0]!.init!.body!) as { model: string; state: { agent: string; screen: string }; questions: Record<string, unknown> }
    expect(parsed.model).toBe('jev-latest')
    expect(parsed.state).toEqual({ agent: 'claude', screen: 'Allow bash?' })
    expect(parsed.questions.needs_attention).toBeDefined()
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]!.ms).toBe(BLOCKED_CHECK_TIMEOUT_MS)
    expect(scheduled[0]!.cancelled).toBe(true)
  })

  test('custom URL without key omits Authorization header', async () => {
    const calls: Array<{ url: string; init?: HttpInit }> = []
    const host = fakeHost({
      http: async (url, init) => {
        calls.push({ url, init })
        return okJson(0.02)
      },
    })
    const cfg: BlockedCheckConfig = { ...DEFAULT_CFG, url: 'http://127.0.0.1:8787/v1/systemone' }
    const answer = await askBlocked(host, cfg, { agent: 'senpi', screen: 'working...' })
    expect(answer).toEqual({ ok: true, probability: 0.02 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init?.headers).toEqual({ 'content-type': 'application/json' })
  })

  test('official URL without key, invalid URL, and empty screen return not-ok without fetching', async () => {
    let fetches = 0
    const host = fakeHost({
      http: async () => {
        fetches++
        return okJson(0.5)
      },
    })
    expect((await askBlocked(host, DEFAULT_CFG, { agent: 'claude', screen: 'Allow?' })).ok).toBe(false)
    expect((await askBlocked(host, { ...DEFAULT_CFG, url: 'http://example.com/v1' }, { agent: 'claude', screen: 'Allow?' })).ok).toBe(false)
    expect((await askBlocked(host, { ...DEFAULT_CFG, url: 'http://127.0.0.1:8787' }, { agent: 'claude', screen: '  \n\n  ' })).ok).toBe(false)
    expect(fetches).toBe(0)
  })

  test('handles HTTP 401, 422, 429, 529 and never leaks the API key from body or fetch errors', async () => {
    const key = 'ts_super_secret_token_xyz'
    for (const status of [401, 422, 429, 529]) {
      const host = fakeHost({
        env: { TYPESAFE_API_KEY: key },
        http: async () => ({ status, ok: false, text: `error echoing ${key}` }),
      })
      const r = await askBlocked(host, DEFAULT_CFG, { agent: 'claude', screen: 'Allow?' })
      expect(r).toEqual({ ok: false, reason: `http ${status}` })
      expect(JSON.stringify(r)).not.toContain(key)
    }

    const badJsonHost = fakeHost({
      env: { TYPESAFE_API_KEY: key },
      http: async () => ({ status: 200, ok: true, text: `not-json ${key}` }),
    })
    const badJson = await askBlocked(badJsonHost, DEFAULT_CFG, { agent: 'claude', screen: 'Allow?' })
    expect(badJson.ok).toBe(false)
    expect(JSON.stringify(badJson)).not.toContain(key)

    const rejectHost = fakeHost({
      env: { TYPESAFE_API_KEY: key },
      http: async () => {
        throw new Error(`network failure with ${key}`)
      },
    })
    const rejected = await askBlocked(rejectHost, DEFAULT_CFG, { agent: 'claude', screen: 'Allow?' })
    expect(rejected).toEqual({ ok: false, reason: 'fetch failed' })
    expect(JSON.stringify(rejected)).not.toContain(key)
  })

  test('never-answering fetch times out through the clock and late rejection is swallowed', async () => {
    const { clock, scheduled, fireAll } = controllableClock()
    let rejectFetch!: (err: Error) => void
    const host = fakeHost({
      env: { TYPESAFE_API_KEY: 'ts_key' },
      http: () =>
        new Promise<HttpResponse>((_resolve, reject) => {
          rejectFetch = reject
        }),
    })
    const pending = askBlocked({ env: host.env, http: host.http, clock }, DEFAULT_CFG, { agent: 'claude', screen: 'Allow?' })
    // Let env.get resolve and http.fetch start.
    await Promise.resolve()
    await Promise.resolve()
    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]!.ms).toBe(BLOCKED_CHECK_TIMEOUT_MS)
    fireAll()
    const answer = await pending
    expect(answer).toEqual({ ok: false, reason: 'timeout' })
    // Rejecting after the timeout must not cause an unhandled rejection.
    rejectFetch(new Error('late network error ts_key'))
    await Promise.resolve()
  })
})

describe('blocked_check config normalization and problems', () => {
  const baseRaw = {
    profiles: { 'claude-sonnet': { agent: 'claude', family: 'claude', args: [] } },
    categories: { deep: ['claude-sonnet'] },
  }
  const agents = { claude: { launch: 'herdr-kind', kind: 'claude', bin: 'claude' } }

  test('defaults to disabled when absent and fills defaults', () => {
    const cfg = normalizeConfig('/c.json', baseRaw, agents)
    expect(cfg.blockedCheck).toEqual({
      enabled: false,
      url: BLOCKED_CHECK_URL,
      model: 'jev-latest',
      falseAlarmBelow: 0.1,
    })
    expect(configProblems(cfg)).toEqual([])
  })

  test('only enabled: true enables, and invalid values are ignored while disabled', () => {
    const cfg = normalizeConfig('/c.json', { ...baseRaw, blocked_check: { enabled: 'yes', url: 'http://evil.com', false_alarm_below: 5 } }, agents)
    expect(cfg.blockedCheck?.enabled).toBe(false)
    expect(configProblems(cfg)).toEqual([])
  })

  test('reports invalid url and out-of-range or non-number threshold when enabled', () => {
    const badUrl = normalizeConfig('/c.json', { ...baseRaw, blocked_check: { enabled: true, url: 'http://example.com/v1' } }, agents)
    expect(configProblems(badUrl).some(p => p.includes('blocked_check.url'))).toBe(true)

    const nonStringUrl = normalizeConfig('/c.json', { ...baseRaw, blocked_check: { enabled: true, url: 123 } }, agents)
    expect(configProblems(nonStringUrl).some(p => p.includes('blocked_check.url'))).toBe(true)

    const credUrl = normalizeConfig('/c.json', { ...baseRaw, blocked_check: { enabled: true, url: 'https://u:p@api.typesafe.ai/v1/systemone' } }, agents)
    expect(configProblems(credUrl).some(p => p.includes('blocked_check.url'))).toBe(true)

    for (const badThreshold of [-0.1, 1.1, '0.1', null]) {
      const cfg = normalizeConfig('/c.json', { ...baseRaw, blocked_check: { enabled: true, false_alarm_below: badThreshold } }, agents)
      expect(configProblems(cfg).some(p => p.includes('blocked_check.false_alarm_below'))).toBe(true)
    }

    const okLocal = normalizeConfig('/c.json', { ...baseRaw, blocked_check: { enabled: true, url: 'http://localhost:8787', false_alarm_below: 0 } }, agents)
    expect(configProblems(okLocal)).toEqual([])
  })
})

describe('/omh check missing TYPESAFE_API_KEY problem', () => {
  const AGENTS = { claude: { launch: 'herdr-kind', kind: 'claude', bin: 'claude' } }
  const BASE_CFG = {
    backend: 'herdr',
    quota: { enabled: false },
    profiles: { 'claude-sonnet': { agent: 'claude', family: 'claude', args: [] } },
    categories: { deep: ['claude-sonnet'] },
  }

  function runCheck(config: unknown, env: Partial<Record<'TYPESAFE_API_KEY', string>> = {}) {
    const host = fakeHost({
      assets: { agents: AGENTS, config },
      env: { HERDR_ENV: '1', HOME: '/home/u', ...env },
      lead: { pane: 'w1:p1', session: null },
      process: argv => (argv[0] === 'sh' ? { exitCode: 0, stdout: '/usr/bin/ok\n', stderr: '' } : { exitCode: 0, stdout: '', stderr: '' }),
    })
    const saved = {
      $: rt.$, paths: rt.paths, cfg: rt.cfg, selfPane: rt.selfPane, selfTerminal: rt.selfTerminal, options: rt.options,
      paneSeen: rt.paneSeen, wakeGuards: rt.wakeGuards, watchers: rt.watchers, timers: rt.timers, queues: rt.queues, versions: rt.versions,
    }
    rt.$ = host as never
    rt.paths = new Paths('/work', '/work/.omh')
    rt.cfg = null
    rt.selfPane = 'w1:p1'
    rt.selfTerminal = null
    rt.options = optionsOf({})
    rt.paneSeen = new Map()
    rt.wakeGuards = new Map()
    rt.watchers = new Map()
    rt.timers = new Map()
    rt.queues = new Map()
    rt.versions = null
    return check().finally(() => Object.assign(rt, saved))
  }

  test('reports a problem when enabled with the default url and TYPESAFE_API_KEY is unset', async () => {
    const res = await runCheck({ ...BASE_CFG, blocked_check: { enabled: true } })
    expect(res.ok).toBe(false)
    expect(res.text).toContain('1 problem')
    expect(res.text).toContain('TYPESAFE_API_KEY')
  })

  test('passes when TYPESAFE_API_KEY is set, or with a custom url, or when disabled', async () => {
    const withKey = await runCheck({ ...BASE_CFG, blocked_check: { enabled: true } }, { TYPESAFE_API_KEY: 'ts_live_key' })
    expect(withKey.ok).toBe(true)
    expect(withKey.text).not.toContain('ts_live_key')

    const customUrl = await runCheck({ ...BASE_CFG, blocked_check: { enabled: true, url: 'http://127.0.0.1:8787' } })
    expect(customUrl.ok).toBe(true)

    const disabled = await runCheck({ ...BASE_CFG, blocked_check: { enabled: false } })
    expect(disabled.ok).toBe(true)
  })
})
