// Where the run's progress shows, as the `display` option says:
//
//   statusline  added to the end of Claude Code's own hint line under the prompt, while a run is open —
//                 ⏵⏵ auto mode on · esc to interrupt · omh demo ██░░░░ 2/5 · W1/2 · ●2 ◆1 ⚠  1 · quota claude 92%
//               The engine keeps drawing its line (mode pill, background tasks, …); the mod only adds
//               its `tail`, which the terminal draws dim and cuts where the row ends.
//   panel       one row above the prompt while a run is open —
//                 omh demo ██░░░░ 2/5 · W1/2 · ●2 ◆1 ⚠  1 · quota claude 92%
//   off         neither.
//
// Anything else (model, folder, branch, usage) belongs in Claude Code's own status line; the mod
// writes .omh/status.json for one (claudecode/statusline/omh-wave).

import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { overviewLine, overviewSegments, progressLine, progressSegments, reviewLine, reviewSegments, type Segment, type Tone } from '../../core/progress'
import { rt } from '../../core/runtime'
import type { OmhQuota, OmhRunView, OmhUnreadReview } from '../../core/types'

export { displayOf } from '../../core/config'
export type { Display } from '../../core/host'
export { progressBar } from '../../core/progress'

// The run and quota the mod keeps (core/runtime.ts); a read must name a const of its own file, and
// reading either while drawing redraws when it changes.
const RUN = atom({ plugin: 'oh-my-herdr', key: 'run' } as const, null, { shape: 'run-1' })
const QUOTA = atom({ plugin: 'oh-my-herdr', key: 'quota' } as const, {}, { shape: 'quota-1' })
const OVERVIEW = atom({ plugin: 'oh-my-herdr', key: 'overview' } as const, null, { shape: 'overview-1' })
const REVIEWS = atom({ plugin: 'oh-my-herdr', key: 'reviews' } as const, [] as OmhUnreadReview[], { shape: 'reviews-1' })

/** omh <run> ██░░░░ 2/5 · W1/2 · ●2 ◆1 ⚠  1 · quota claude 92%; null with no open run. */
export function progressText(run: OmhRunView | null, quota: Record<string, OmhQuota> = {}): string | null {
  return progressLine(run, quota)
}

/** `display: statusline`: what to add to the engine's hint line, or null to leave it as it is. */
export async function statusTail($: EngineInterface): Promise<string | null> {
  const run = await read($, RUN)
  const quota = await read($, QUOTA)
  const overview = await read($, OVERVIEW)
  const reviews = await read($, REVIEWS)
  const base = progressText(run, quota ?? {}) ?? (rt.paths?.boundRun ? null : overviewLine(overview))
  const mark = reviewLine(reviews)
  if (mark === null) return base
  return base === null ? `omh ${mark}` : `${base} · ${mark}`
}

/** Tone → the props the engine's Text takes for it. */
const TONE = {
  accent: { color: 'claude' },
  muted: { dimColor: true },
  warning: { color: 'warning' },
  error: { color: 'error' },
  success: { color: 'success' },
  info: { color: 'suggestion' },
  base: {},
} satisfies Record<Tone, Record<string, unknown>>

/** `display: panel`: one row above the prompt while a run or worktree overview is open; null otherwise. */
export async function progressPanel($: EngineInterface, el: { Box: any; Text: any }): Promise<unknown> {
  const run = await read($, RUN)
  const quota = await read($, QUOTA)
  const overview = await read($, OVERVIEW)
  const reviews = await read($, REVIEWS)
  const base = progressSegments(run, quota ?? {}) ?? (rt.paths?.boundRun ? null : overviewSegments(overview))
  const mark = reviewSegments(reviews)
  const segs: Segment[] | null =
    mark === null
      ? base
      : base === null
        ? [{ text: 'omh ', tone: 'accent', bold: true }, ...mark]
        : [...base, { text: ' · ', tone: 'muted' }, ...mark]
  if (segs === null) return null
  const { Box, Text } = el
  return (
    <Box flexDirection="row" flexWrap="nowrap">
      <Text wrap="truncate-end">
        {segs.map((seg: Segment, i: number) => (
          <Text key={i} {...TONE[seg.tone]} bold={seg.bold}>{seg.text}</Text>
        ))}
      </Text>
    </Box>
  )
}
