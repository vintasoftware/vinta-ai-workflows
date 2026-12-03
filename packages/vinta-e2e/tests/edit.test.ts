import { describe, expect, it } from 'vitest'

import { clipCuts, filterFor, planCuts } from '../src/edit.ts'
import type { Mark } from '../src/recorder.ts'

const mark = (at: number, kind: Mark['kind'], seconds?: number): Mark => ({
  at,
  kind,
  label: '',
  ...(seconds === undefined ? {} : { seconds }),
})

describe('planCuts', () => {
  it('splits a segment into cards, idle spans and the active footage between them', () => {
    const cuts = planCuts([
      mark(0, 'start'),
      mark(1, 'card', 3),
      mark(10, 'idle-start'),
      mark(100, 'idle-end'),
      mark(120, 'end'),
    ])
    expect(cuts).toEqual([
      { start: 0, stop: 1, kind: 'active' },
      { start: 1, stop: 4, kind: 'card' },
      { start: 4, stop: 10, kind: 'active' },
      { start: 10, stop: 100, kind: 'idle' },
      { start: 100, stop: 120, kind: 'active' },
    ])
  })

  it('treats a segment that ended mid-wait as idle to its end', () => {
    const cuts = planCuts([mark(0, 'start'), mark(5, 'idle-start'), mark(60, 'end')])
    expect(cuts.at(-1)).toEqual({ start: 5, stop: 60, kind: 'idle' })
  })

  it('clips a card at the end of the segment', () => {
    expect(planCuts([mark(0, 'card', 10), mark(4, 'end')])).toEqual([
      { start: 0, stop: 4, kind: 'card' },
    ])
  })

  it('has nothing to cut in a segment that never ended', () => {
    expect(planCuts([mark(0, 'start'), mark(3, 'card', 3)])).toEqual([])
  })

  it('never lets spans overlap', () => {
    const cuts = planCuts([
      mark(0, 'card', 5),
      mark(3, 'idle-start'),
      mark(20, 'idle-end'),
      mark(30, 'end'),
    ])
    for (const [at, cut] of cuts.entries()) {
      expect(cut.stop).toBeGreaterThan(cut.start)
      if (at > 0) expect(cut.start).toBeGreaterThanOrEqual(cuts[at - 1]?.stop ?? 0)
    }
  })
})

describe('clipCuts', () => {
  const cuts = planCuts([
    mark(0, 'card', 3),
    mark(10, 'idle-start'),
    mark(50, 'idle-end'),
    mark(80, 'end'),
  ])

  it('ends the segment where a discarded attempt began', () => {
    expect(clipCuts(cuts, 30)).toEqual([
      { start: 0, stop: 3, kind: 'card' },
      { start: 3, stop: 10, kind: 'active' },
      { start: 10, stop: 30, kind: 'idle' },
    ])
  })

  it('drops a whole segment discarded from its start', () => {
    expect(clipCuts(cuts, 0)).toEqual([])
  })

  it('keeps everything when nothing is discarded', () => {
    expect(clipCuts(cuts, Number.POSITIVE_INFINITY)).toEqual(cuts)
  })
})

describe('filterFor', () => {
  it('drops the squeezed frames of an idle span before de-duplicating', () => {
    expect(filterFor('idle', 24)).toMatch(/^setpts=PTS\/24,fps=25,mpdecimate/)
  })

  it('leaves cards alone', () => {
    expect(filterFor('card', 24)).toBe('null')
  })
})
