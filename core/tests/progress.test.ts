// The status lines as plain data: the unread-review mark, and the guarantee that an empty review
// list leaves every existing output exactly as it was.

import { describe, expect, test } from 'bun:test'

import { overviewLine, overviewSegments, progressLine, progressSegments, reviewLine, reviewSegments } from '../progress'
import { fakeHost } from '../testing/fake-host'
import type { OmhOverview, OmhRunView, OmhUnreadReview } from '../types'

const RUN: OmhRunView = {
  id: 'r1',
  dir: '/work/.omh/runs/r1',
  goal: 'g',
  current: 1,
  waves: [
    {
      id: 1,
      gate: 'tests pass',
      gatePassed: false,
      tasks: [
        { id: 'T1', title: 'a', category: 'quick', status: 'verified', worker: 'w1', profile: 'go-fast', note: null },
        { id: 'T2', title: 'b', category: 'quick', status: 'alert', worker: 'w2', profile: 'go-fast', note: 'crashed' },
        { id: 'T3', title: 'c', category: 'quick', status: 'working', worker: 'w3', profile: 'go-fast', note: null },
      ],
    },
    { id: 2, gate: 'review', gatePassed: false, tasks: [] },
  ],
}

const OVERVIEW: OmhOverview = { running: 2, done: 1, alerts: 1, draft: true }

const review = (...numbers: number[]): OmhUnreadReview[] => numbers.map((number, i) => ({ id: `r${i + 1}`, number }))

describe('reviewSegments & reviewLine', () => {
  test('no unread reviews: null', () => {
    expect(reviewSegments([])).toBeNull()
    expect(reviewSegments(null)).toBeNull()
    expect(reviewSegments(undefined)).toBeNull()
    expect(reviewLine([])).toBeNull()
  })

  test('one to three: the PR numbers, repeated numbers shown once', () => {
    expect(reviewLine(review(42))).toBe('✉ #42')
    expect(reviewLine(review(42, 43))).toBe('✉ #42 #43')
    expect(reviewLine(review(42, 43, 44))).toBe('✉ #42 #43 #44')
    expect(reviewLine(review(42, 42))).toBe('✉ #42')
    expect(reviewLine(review(42, 43, 42))).toBe('✉ #42 #43')
  })

  test('more than three: the count of distinct numbers', () => {
    expect(reviewLine(review(42, 43, 44, 45))).toBe('✉ 4')
    expect(reviewLine(review(42, 43, 44, 45, 46))).toBe('✉ 5')
    expect(reviewLine(review(42, 43, 44, 42))).toBe('✉ #42 #43 #44')
  })

  test('the mark is one accent segment whose text is the line', () => {
    const segs = reviewSegments(review(42))!
    expect(segs).toHaveLength(1)
    expect(segs[0]!.text).toBe('✉ #42')
    expect(segs[0]!.tone).toBe('accent')
    expect(segs.map(s => s.text).join('')).toBe(reviewLine(review(42))!)
  })

  test('malformed state reads as no mark instead of crashing', () => {
    expect(reviewLine({} as never)).toBeNull()
    expect(reviewLine([{}] as never)).toBeNull()
  })
})

describe('empty review list: existing outputs unchanged', () => {
  test('progress and overview lines keep today’s exact strings', () => {
    expect(progressLine(RUN)).toBe('omh r1 ░░░░░░ 0/3 · W1/2 · ●1 ⚠  1')
    expect(progressSegments(RUN)!.map(s => s.text).join('')).toBe('omh r1 ░░░░░░ 0/3 · W1/2 · ●1 ⚠  1')
    expect(overviewLine(OVERVIEW)).toBe('omh 2 running · 1 done · ⚠  1 · ✎ draft')
    expect(overviewSegments(OVERVIEW)!.map(s => s.text).join('')).toBe('omh 2 running · 1 done · ⚠  1 · ✎ draft')
    expect(progressLine(null)).toBeNull()
    expect(overviewLine({ running: 0, done: 0, alerts: 0, draft: false })).toBeNull()
  })
})

describe('fake host reviews cell', () => {
  test('always present, empty by default, settable through options and updates', async () => {
    const plain = fakeHost()
    expect(await plain.state.reviews!.get()).toEqual([])
    const seeded = fakeHost({ state: { reviews: review(42) } })
    expect(await seeded.state.reviews!.get()).toEqual(review(42))
    await seeded.state.reviews!.set(list => [...list, { id: 'r9', number: 43 }])
    expect(await seeded.state.reviews!.get()).toEqual([...review(42), { id: 'r9', number: 43 }])
  })
})
