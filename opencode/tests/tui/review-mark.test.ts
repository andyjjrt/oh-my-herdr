// The unread-review mark in opencode's prompt footer / composer row, carried by the snapshot.
// With no unread reviews, and for an older server whose snapshot has no reviews field, every line
// is what it was before.

import { afterEach, describe, expect, test } from 'bun:test'

import type { OmhUnreadReview } from '../../../core/types'
import { rpcApi } from '../../src/rpc/client'
import { EMPTY_SNAPSHOT, type Snapshot } from '../../src/rpc/protocol'
import { installRpc, type RpcHost } from '../../src/rpc/server'
import { statusLine, statusSegments } from '../../src/tui/view'
import { resetForTest, setup } from '../server/fake'
import { fakeTransport, sampleRun, snap } from './fixtures'

const RUN_LINE = 'omh demo ██░░░░ 2/5 · W2/3 · ●1 ◆1 ⚠  1'
const OVERVIEW = { running: 2, done: 1, alerts: 1, draft: true }
const OVERVIEW_LINE = 'omh 2 running · 1 done · ⚠  1 · ✎ draft'

const review = (...numbers: number[]): OmhUnreadReview[] => numbers.map((number, i) => ({ id: `r${i + 1}`, number }))

afterEach(() => resetForTest())

describe('empty review list: outputs unchanged', () => {
  test('run and overview lines keep today’s exact strings', () => {
    expect(statusLine(snap({ reviews: [] }))).toBe(RUN_LINE)
    expect(statusLine({ ...snap({ run: null }), overview: OVERVIEW, reviews: [] })).toBe(OVERVIEW_LINE)
    expect(statusSegments(snap({ reviews: [] }))!.map(s => s.text).join('')).toBe(RUN_LINE)
    expect(statusLine({ ...EMPTY_SNAPSHOT, reviews: [] })).toBeNull()
  })

  test('a snapshot from an older server without the reviews field works', () => {
    const old: Snapshot = { active: true, display: 'statusline', run: sampleRun(), workers: {}, quota: {} }
    expect(statusLine(old)).toBe(RUN_LINE)
    expect(statusLine({ ...old, run: null, overview: OVERVIEW } as never)).toBe(OVERVIEW_LINE)
  })
})

describe('status line mark', () => {
  test('after the run progress', () => {
    expect(statusLine(snap({ reviews: review(42) }))).toBe(`${RUN_LINE} · ✉ #42`)
  })

  test('after the worktree overview', () => {
    expect(statusLine({ ...snap({ run: null }), overview: OVERVIEW, reviews: review(42) })).toBe(`${OVERVIEW_LINE} · ✉ #42`)
  })

  test('alone with neither run nor overview: omh ✉ #42', () => {
    expect(statusLine(snap({ run: null, reviews: review(42) }))).toBe('omh ✉ #42')
  })

  test('one, two, three and four reviews', () => {
    expect(statusLine(snap({ run: null, reviews: review(42) }))).toBe('omh ✉ #42')
    expect(statusLine(snap({ run: null, reviews: review(42, 43) }))).toBe('omh ✉ #42 #43')
    expect(statusLine(snap({ run: null, reviews: review(42, 43, 44) }))).toBe('omh ✉ #42 #43 #44')
    expect(statusLine(snap({ run: null, reviews: review(42, 43, 44, 45) }))).toBe('omh ✉ 4')
    expect(statusLine(snap({ run: null, reviews: review(42, 42) }))).toBe('omh ✉ #42')
  })
})

describe('snapshot carries the reviews cell', () => {
  test('server snapshot reads the unread reviews state and the TUI redraws from it', async () => {
    const { fake, engine } = await setup({ tools: false, commands: false })
    try {
      const transport = fakeTransportInto(fake)
      const registration = await installRpc(fake.context as unknown as RpcHost)
      const api = rpcApi({ client: transport.client })
      try {
        const before = await api.snapshot()
        expect(before.reviews).toEqual([])

        await engine.state.reviews!.set(() => review(42))
        const after = await api.snapshot()
        expect(after.reviews).toEqual(review(42))
        expect(statusLine({ ...after, run: null, overview: null })).toBe('omh ✉ #42')

        await engine.state.reviews!.set(list => [...list, { id: 'r2', number: 43 }])
        const next = await api.snapshot()
        expect(statusLine({ ...next, run: null, overview: null })).toBe('omh ✉ #42 #43')
      } finally {
        await registration?.dispose()
      }
    } finally {
      await fake.close()
    }
  })
})

function fakeTransportInto(fake: Awaited<ReturnType<typeof setup>>['fake']) {
  const transport = fakeTransport()
  ;(fake.context as any).rpc = transport.server
  return transport
}
