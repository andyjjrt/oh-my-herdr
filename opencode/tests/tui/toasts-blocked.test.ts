import { describe, expect, test } from 'bun:test'

import { toastsBetween } from '../../src/tui/toasts'
import { snap, worker } from './fixtures'

describe('toasts with blockedHold', () => {
  const held = (checks: number, nextAt = 30_000) => ({
    ...worker('w2', 'blocked', 'T4'),
    blockedHold: { id: 'h', checks, nextAt },
  })

  test('no toast while blockedHold is set, and one toast when the hold clears while still blocked', () => {
    const running = snap({ workers: { w2: worker('w2', 'running', 'T4') } })
    const hold0 = snap({ workers: { w2: held(0, 30_000) } })
    const hold1 = snap({ workers: { w2: held(1, 60_000) } })
    const alerted = snap({
      workers: {
        w2: {
          ...worker('w2', 'blocked', 'T4'),
          blockedHold: null,
          diagnosis: { verdict: 'permission-prompt', evidence: 'Allow?', hint: 'Read it.', at: 90_000 },
        },
      },
    })

    expect(toastsBetween(running, hold0)).toEqual([])
    expect(toastsBetween(hold0, hold1)).toEqual([])

    const raised = toastsBetween(hold1, alerted)
    expect(raised).toHaveLength(1)
    expect(raised[0]).toMatchObject({ title: 'omh: w2 is blocked', variant: 'warning' })
    expect(raised[0]!.message).toContain('task T4')
    expect(raised[0]!.message).toContain('permission-prompt')

    // Subsequent snapshots with the alert already shown do not repeat the toast.
    expect(toastsBetween(alerted, alerted)).toEqual([])
  })

  test('no toast when a held blocked worker recovers', () => {
    const hold0 = snap({ workers: { w2: held(0) } })
    const recovered = snap({ workers: { w2: worker('w2', 'running', 'T4') } })
    const finished = snap({ workers: { w2: worker('w2', 'finished', 'T4') } })

    expect(toastsBetween(hold0, recovered)).toEqual([])
    expect(toastsBetween(hold0, finished)).toEqual([])
  })

  test('without holds, a worker becoming blocked raises one toast immediately', () => {
    const running = snap({ workers: { w2: worker('w2', 'running', 'T4') } })
    const blocked = snap({ workers: { w2: worker('w2', 'blocked', 'T4') } })
    expect(toastsBetween(running, blocked)).toHaveLength(1)
    expect(toastsBetween(blocked, blocked)).toEqual([])
  })
})
