// The unread-review mark in the Claude Code status surfaces: statusline tail and panel row, alone,
// beside a run or the worktree overview, and in a bound session. With no unread reviews both
// surfaces draw exactly what they drew before.

import { describe, expect, test } from 'claude-code/testing'

import { Paths } from '../core/files'
import { rt } from '../core/runtime'
import type { OmhOverview, OmhRunView, OmhUnreadReview } from '../core/types'
import { progressPanel, statusTail } from '../hooks/lib/statusbar'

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

const RUN_LINE = 'omh r1 ░░░░░░ 0/3 · W1/2 · ●1 ⚠  1'
const OVERVIEW: OmhOverview = { running: 1, done: 2, alerts: 0, draft: false }
const OVERVIEW_LINE = 'omh 1 running · 2 done'

const review = (...numbers: number[]): OmhUnreadReview[] => numbers.map((number, i) => ({ id: `r${i + 1}`, number }))

type Values = { run?: OmhRunView | null; overview?: OmhOverview | null; reviews?: unknown }

type Drawn = { type: string; props: Record<string, unknown>; children: unknown[] }
const nodes = (d: Drawn) => d.children.filter((c): c is Drawn => typeof c === 'object' && c !== null && 'props' in c)
const textOf = (d: unknown): string =>
  typeof d === 'string' || typeof d === 'number' ? String(d) : d && typeof d === 'object' && 'children' in d ? (d as Drawn).children.map(textOf).join('') : ''

const HINT = {
  plugin: 'oh-my-herdr',
  component: 'PromptHint',
  props: { isDraft: false, isWorking: false, hint: '(shift+tab to cycle) · esc to interrupt' },
} as const
const HINT_TEXT = '(shift+tab to cycle) · esc to interrupt'

const ABOVE = {
  plugin: 'oh-my-herdr',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20 },
} as const

/** Registers the test's state and a stand-in engine that draws the hint plus its tail. */
function install(on: any) {
  const box = { values: {} as Values, version: 0 }
  on('state.get', ((_: unknown, e: { key: string }) => ({
    value: {
      value: {
        shape: `${e.key}-1`,
        value:
          e.key === 'run'
            ? (box.values.run ?? null)
            : e.key === 'overview'
              ? (box.values.overview ?? null)
              : e.key === 'reviews'
                ? (box.values.reviews ?? [])
                : {},
      },
      version: ++box.version,
    },
  })) as never)
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return Text({
      children: e.component === 'PromptHint' ? `${e.props.hint}${e.props.tail ? ` | ${e.props.tail}` : ''}` : 'engine',
    })
  })
  return box
}

async function draw($: any, site: typeof HINT | typeof ABOVE) {
  const ui = await $.ui.mount({ ...site, surface: 'terminal' } as never)
  const drawn = (await ui.drawn()) as Drawn
  const text = textOf(drawn)
  await ui.unmount()
  return { drawn, text }
}

/** The tail the statusline adds after its own hint, or null when it adds nothing. */
async function tail($: any, box: { values: Values }, values: Values): Promise<string | null> {
  box.values = values
  const { text } = await draw($, HINT)
  if (text === HINT_TEXT) return null
  return text.startsWith(`${HINT_TEXT} | `) ? text.slice(HINT_TEXT.length + 3) : text
}

/** The text of the panel row above the prompt, or null when there is no row. */
async function panelRow($: any, box: { values: Values }, values: Values): Promise<string | null> {
  box.values = values
  const { drawn } = await draw($, ABOVE)
  if (textOf(drawn) === 'engine') return null
  return textOf(nodes(drawn)[0])
}

/** A plugin-shaped $ for calling statusbar.tsx directly from the test's module graph. */
function fakeDollar(values: Values) {
  return {
    state: {
      get: async (ref: { key: string }) => ({
        value: {
          shape: `${ref.key}-1`,
          value:
            ref.key === 'run'
              ? (values.run ?? null)
              : ref.key === 'overview'
                ? (values.overview ?? null)
                : ref.key === 'reviews'
                  ? (values.reviews ?? [])
                  : {},
        },
        version: 1,
      }),
    },
  } as never
}

describe('empty review list: outputs unchanged', () => {
  test('statusline: no run, no overview -> nothing; run and overview keep today’s line', async ($, on) => {
    const box = install(on)
    expect(await tail($, box, {})).toBeNull()
    expect(await tail($, box, { run: RUN })).toBe(RUN_LINE)
    expect(await tail($, box, { overview: OVERVIEW })).toBe(OVERVIEW_LINE)
  })

  test('panel: no run, no overview -> nothing; run keeps today’s row', { options: { display: 'panel' } }, async ($, on) => {
    const box = install(on)
    expect(await panelRow($, box, {})).toBeNull()
    expect(await panelRow($, box, { run: RUN })).toBe(RUN_LINE)
  })
})

describe('statusline mark', () => {
  test('after the run progress', async ($, on) => {
    const box = install(on)
    expect(await tail($, box, { run: RUN, reviews: review(42) })).toBe(`${RUN_LINE} · ✉ #42`)
  })

  test('after the worktree overview', async ($, on) => {
    const box = install(on)
    expect(await tail($, box, { overview: OVERVIEW, reviews: review(42) })).toBe(`${OVERVIEW_LINE} · ✉ #42`)
  })

  test('alone with neither run nor overview: omh ✉ #42', async ($, on) => {
    const box = install(on)
    expect(await tail($, box, { reviews: review(42) })).toBe('omh ✉ #42')
  })

  test('one, two, three and four reviews', async ($, on) => {
    const box = install(on)
    const cases: [OmhUnreadReview[], string][] = [
      [review(42), 'omh ✉ #42'],
      [review(42, 43), 'omh ✉ #42 #43'],
      [review(42, 43, 44), 'omh ✉ #42 #43 #44'],
      [review(42, 43, 44, 45), 'omh ✉ 4'],
    ]
    for (const [reviews, expected] of cases) {
      expect(await tail($, box, { reviews })).toBe(expected)
    }
  })

  test('a bound session still shows the mark, beside its run or alone', async () => {
    const saved = rt.paths
    rt.paths = new Paths('/repo', '/repo/.omh', 'r1')
    try {
      expect(await statusTail(fakeDollar({ overview: OVERVIEW, reviews: review(42) }))).toBe('omh ✉ #42')
      expect(await statusTail(fakeDollar({ run: RUN, reviews: review(42) }))).toBe(`${RUN_LINE} · ✉ #42`)
    } finally {
      rt.paths = saved
    }
  })
})

describe('panel mark', () => {
  test('after the run progress', { options: { display: 'panel' } }, async ($, on) => {
    const box = install(on)
    expect(await panelRow($, box, { run: RUN, reviews: review(42) })).toBe(`${RUN_LINE} · ✉ #42`)
  })

  test('after the worktree overview', { options: { display: 'panel' } }, async ($, on) => {
    const box = install(on)
    expect(await panelRow($, box, { overview: OVERVIEW, reviews: review(42) })).toBe(`${OVERVIEW_LINE} · ✉ #42`)
  })

  test('alone, and for four reviews the count', { options: { display: 'panel' } }, async ($, on) => {
    const box = install(on)
    expect(await panelRow($, box, { reviews: review(42) })).toBe('omh ✉ #42')
    expect(await panelRow($, box, { reviews: review(42, 43, 44, 45) })).toBe('omh ✉ 4')
  })

  test('a bound session shows the mark too', async () => {
    const saved = rt.paths
    rt.paths = new Paths('/repo', '/repo/.omh', 'r1')
    try {
      const panel = await progressPanel(fakeDollar({ overview: OVERVIEW, reviews: review(42) }) as never, { Box: 'Box', Text: 'Text' } as never)
      expect(textOf(panel)).toBe('omh ✉ #42')
    } finally {
      rt.paths = saved
    }
  })
})
