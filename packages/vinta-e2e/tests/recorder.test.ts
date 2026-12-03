import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { nextSegment, salvageSegments } from '../src/recorder.ts'

const dirs: string[] = []
const videoDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-e2e-recorder-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0

describe('nextSegment', () => {
  it('starts at 1', () => {
    expect(nextSegment(videoDir())).toBe(1)
    expect(nextSegment(join(tmpdir(), 'vinta-e2e-missing-dir'))).toBe(1)
  })

  it('skips a segment a crashed session started but never finished', () => {
    const dir = videoDir()
    writeFileSync(join(dir, 'segment-1.webm'), '')
    writeFileSync(join(dir, 'segment-1.marks.jsonl'), '')
    expect(nextSegment(dir)).toBe(2)
    mkdirSync(join(dir, '.raw-2'))
    writeFileSync(join(dir, 'segment-2.marks.jsonl'), '{"at":0,"kind":"start","label":""}\n')
    expect(nextSegment(dir)).toBe(3)
  })
})

describe.skipIf(!hasFfmpeg)('salvageSegments', () => {
  it("turns a crashed session's raw video into a segment whose marks end with the footage", async () => {
    const dir = videoDir()
    mkdirSync(join(dir, '.raw-1'))
    const raw = join(dir, '.raw-1', 'page@abc.webm')
    const made = spawnSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=white:s=64x48:d=2',
      '-c:v',
      'libvpx',
      raw,
    ])
    expect(made.status).toBe(0)
    writeFileSync(
      join(dir, 'segment-1.marks.jsonl'),
      '{"at":0,"kind":"start","label":""}\n{"at":0.5,"kind":"idle-start","label":""}\n',
    )

    expect(await salvageSegments(dir, join(dir, 'edit.log'))).toEqual([1])

    expect(existsSync(join(dir, 'segment-1.webm'))).toBe(true)
    expect(existsSync(raw)).toBe(false)
    const marks = readFileSync(join(dir, 'segment-1.marks.jsonl'), 'utf8').trim().split('\n')
    expect(marks).toHaveLength(3)
    const end = JSON.parse(marks[2] as string) as { at: number; kind: string }
    expect(end.kind).toBe('end')
    expect(end.at).toBeGreaterThan(1.5)
    expect(await salvageSegments(dir, join(dir, 'edit.log'))).toEqual([])
  })
})
