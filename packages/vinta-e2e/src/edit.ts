/**
 * Cuts the recorded segments into one walkthrough video with ffmpeg.
 *
 * Title cards play at normal speed. Idle spans (agents working) are sped up
 * and then de-duplicated; everything else keeps its motion but drops frames
 * that do not change, so the pauses between steps disappear.
 *
 * The `fps` after the speed-up is load-bearing: `setpts` alone squeezes the
 * timestamps but keeps every frame, and the decimate's own `setpts` then
 * re-times by frame count — so without `fps` dropping the squeezed frames,
 * nothing would play faster.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Mark } from './recorder.ts'
import { recordedSegments, salvageSegments, segmentPaths } from './recorder.ts'
import { type Log, run } from './shell.ts'

export type CutKind = 'card' | 'idle' | 'active'

export interface Cut {
  start: number
  stop: number
  kind: CutKind
}

const FPS = 25
const DECIMATE = `mpdecimate=hi=768:lo=320:frac=0.33:max=10,setpts=N/(${FPS}*TB)`
const ENCODE = [
  '-c:v',
  'libx264',
  '-preset',
  'medium',
  '-crf',
  '23',
  '-pix_fmt',
  'yuv420p',
  '-r',
  String(FPS),
  '-an',
]

/** Splits one segment's timeline into cards, idle spans and the active footage between them. */
export function planCuts(marks: readonly Mark[]): Cut[] {
  const end = [...marks].reverse().find((mark) => mark.kind === 'end')?.at
  if (end === undefined) return []
  const spans: Cut[] = []
  let idleFrom: number | null = null
  for (const mark of marks) {
    if (mark.kind === 'card')
      spans.push({
        start: mark.at,
        stop: Math.min(end, mark.at + (mark.seconds ?? 3.5)),
        kind: 'card',
      })
    else if (mark.kind === 'idle-start') idleFrom = mark.at
    else if (mark.kind === 'idle-end' && idleFrom !== null) {
      spans.push({ start: idleFrom, stop: mark.at, kind: 'idle' })
      idleFrom = null
    }
  }
  // A segment that ended mid-wait (a failure) is idle to its end.
  if (idleFrom !== null) spans.push({ start: idleFrom, stop: end, kind: 'idle' })
  spans.sort((a, b) => a.start - b.start)

  const cuts: Cut[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.start > cursor + 0.2) cuts.push({ start: cursor, stop: span.start, kind: 'active' })
    const start = Math.max(span.start, cursor)
    if (span.stop > start) {
      cuts.push({ start, stop: span.stop, kind: span.kind })
      cursor = span.stop
    }
  }
  if (end > cursor + 0.2) cuts.push({ start: cursor, stop: end, kind: 'active' })
  return cuts
}

export function filterFor(kind: CutKind, idleSpeed: number): string {
  if (kind === 'card') return 'null'
  if (kind === 'idle') return `setpts=PTS/${idleSpeed},fps=${FPS},${DECIMATE}`
  return DECIMATE
}

export function readMarks(path: string): Mark[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Mark)
}

export async function hasFfmpeg(log: Log): Promise<boolean> {
  try {
    const probe = await run('ffmpeg', ['-version'], {
      cwd: tmpdir(),
      logFile: log.file('edit.log'),
      allowFail: true,
    })
    return probe.code === 0
  } catch {
    return false
  }
}

/** Ends a segment's cuts at `from` seconds: what follows is footage the walkthrough leaves out. */
export function clipCuts(cuts: readonly Cut[], from: number): Cut[] {
  return cuts
    .filter((cut) => cut.start < from)
    .map((cut) => ({ ...cut, stop: Math.min(cut.stop, from) }))
    .filter((cut) => cut.stop - cut.start > 0.2)
}

/** Renders every recorded segment and concatenates them. Returns the video's length in seconds. */
export async function editVideo(
  videoDir: string,
  output: string,
  log: Log,
  idleSpeed = 24,
  discarded: readonly { segment: number; from: number }[] = [],
): Promise<number> {
  const logFile = log.file('edit.log')
  for (const index of await salvageSegments(videoDir, logFile)) {
    log.info(`segment ${index} was cut off by a crash; its footage is kept up to where it stopped`)
  }
  const work = mkdtempSync(join(tmpdir(), 'vinta-e2e-edit-'))
  try {
    const parts: string[] = []
    for (const index of recordedSegments(videoDir)) {
      const { video, marks } = segmentPaths(videoDir, index)
      if (!existsSync(marks)) continue
      const cutAt = Math.min(
        Infinity,
        ...discarded.filter((d) => d.segment === index).map((d) => d.from),
      )
      for (const cut of clipCuts(planCuts(readMarks(marks)), cutAt)) {
        const part = join(work, `${String(parts.length).padStart(4, '0')}-${cut.kind}.mp4`)
        await run(
          'ffmpeg',
          [
            '-v',
            'error',
            '-y',
            '-ss',
            cut.start.toFixed(3),
            '-to',
            cut.stop.toFixed(3),
            '-i',
            video,
            '-vf',
            filterFor(cut.kind, idleSpeed),
            ...ENCODE,
            part,
          ],
          { cwd: work, logFile },
        )
        parts.push(part)
      }
    }
    if (parts.length === 0) throw new Error('no recorded segments to edit')
    const listing = join(work, 'parts.txt')
    writeFileSync(listing, parts.map((part) => `file '${part}'\n`).join(''))
    await run(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listing,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        output,
      ],
      {
        cwd: work,
        logFile,
      },
    )
    const probe = await run(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', output],
      {
        cwd: work,
        logFile,
      },
    )
    return Math.round(Number(probe.stdout.trim()))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
