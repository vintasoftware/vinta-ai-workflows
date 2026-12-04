import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import {
  captureFilter,
  parseDriverAddress,
  placement,
  pngSize,
  screenDevice,
  VIDEO,
  type WindowRect,
} from '../src/desktop.ts'
import { refusalReasons, refusedSince, runDirectories } from '../src/flow.ts'
import { loadScenario } from '../src/scenario.ts'
import { addPrototypeLabTab } from '../src/setup.ts'
import { isRecorded, type State } from '../src/state.ts'

const temps: string[] = []
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

describe('the desktop driver file', () => {
  it('reads the port, token and pid', () => {
    expect(parseDriverAddress('{"port":4123,"token":"ab","pid":9}')).toEqual({
      port: 4123,
      token: 'ab',
      pid: 9,
    })
  })

  it('refuses anything else', () => {
    expect(() => parseDriverAddress('{"port":4123,"pid":9}')).toThrow(/port, token, pid/)
    expect(() => parseDriverAddress('{"port":"4123","token":"ab","pid":9}')).toThrow()
    expect(() => parseDriverAddress('{"port":4123,"token":"","pid":9}')).toThrow()
  })
})

describe('placing the window', () => {
  it('centres a 16:10 window as large as the video on a big screen', () => {
    expect(placement({ x: 0, y: 0, width: 3600, height: 2338, scale: 2 })).toEqual({
      width: 1440,
      height: 900,
      x: 180,
      y: 135,
    })
  })

  it('shrinks it to fit a small screen, keeping 16:10', () => {
    const rect = placement({ x: 0, y: 0, width: 2560, height: 1600, scale: 2 })
    expect(rect.height).toBe(700)
    expect(rect.width).toBe(1120)
    expect(rect.x + rect.width).toBeLessThanOrEqual(1280)
  })
})

describe('cutting the window out of the screen', () => {
  const window: WindowRect = {
    x: 360,
    y: 270,
    width: 2880,
    height: 1800,
    scale: 2,
    monitor: { x: 0, y: 0, width: 3600, height: 2338, scale: 2 },
  }

  it('crops in the frame’s own pixels and fits the result to the video', () => {
    expect(captureFilter(window, { width: 3600, height: 2338 })).toBe(
      `crop=2880:1800:360:270,scale=${VIDEO.width}:${VIDEO.height}:force_original_aspect_ratio=decrease,pad=${VIDEO.width}:${VIDEO.height}:(ow-iw)/2:(oh-ih)/2:color=0x0b0d12,setsar=1`,
    )
  })

  it('scales the crop when the screen is captured at logical size', () => {
    expect(captureFilter(window, { width: 1800, height: 1169 })).toMatch(/^crop=1440:900:180:134,/)
  })

  it('keeps the crop inside the frame', () => {
    const off = { ...window, x: 3000 }
    const crop = /^crop=(\d+):(\d+):(\d+):(\d+)/.exec(
      captureFilter(off, { width: 3600, height: 2338 }),
    )
    expect(Number(crop?.[1]) + Number(crop?.[3])).toBeLessThanOrEqual(3600)
  })

  it('needs the monitor', () => {
    expect(() => captureFilter({ ...window, monitor: null }, { width: 1, height: 1 })).toThrow(
      /monitor/,
    )
  })
})

describe('the screen device', () => {
  it('finds the main screen among avfoundation’s devices', () => {
    const listing = [
      '[AVFoundation indev @ 0x1] AVFoundation video devices:',
      '[AVFoundation indev @ 0x1] [0] FaceTime HD Camera',
      '[AVFoundation indev @ 0x1] [3] Capture screen 0',
      '[AVFoundation indev @ 0x1] [4] Capture screen 1',
    ].join('\n')
    expect(screenDevice(listing)).toBe('3')
    expect(screenDevice('[0] FaceTime HD Camera')).toBeNull()
  })

  it('reads a PNG’s size from its header', () => {
    const header = Buffer.alloc(24)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0)
    header.writeUInt32BE(3600, 16)
    header.writeUInt32BE(2338, 20)
    expect(pngSize(header)).toEqual({ width: 3600, height: 2338 })
    expect(() => pngSize(Buffer.from('GIF89a'))).toThrow(/PNG/)
  })
})

describe('the desktop run', () => {
  const state = (desktop: boolean): State => ({
    scenario: 's',
    source: '/s',
    project: '/p',
    stages: {},
    notes: [],
    ...(desktop ? { desktop: { binary: '/b' } } : {}),
  })

  it('records the setup only when the app does it', () => {
    expect(isRecorded('bootstrap', state(true))).toBe(true)
    expect(isRecorded('bootstrap', state(false))).toBe(false)
    expect(isRecorded('spec', state(false))).toBe(true)
    expect(isRecorded('verify', state(true))).toBe(false)
  })

  it('adds the prototype viewer’s files the setup printed, keeping any already there', () => {
    const project = mkdtempSync(join(tmpdir(), 'vinta-e2e-tab-'))
    temps.push(project)
    writeFileSync(join(project, '.gitignore'), '/node_modules/')
    writeFileSync(join(project, 'prototype-lab.config.ts'), '// the team’s own\n')
    const scenario = loadScenario('todos-lists-tags-due')
    expect(addPrototypeLabTab(scenario, project)).toEqual(['prototype-lab.tabs.tsx', '.gitignore'])
    expect(readFileSync(join(project, 'prototype-lab.config.ts'), 'utf8')).toBe(
      '// the team’s own\n',
    )
    expect(readFileSync(join(project, 'prototype-lab.tabs.tsx'), 'utf8')).toMatch(/maestroTabs/)
    expect(readFileSync(join(project, '.gitignore'), 'utf8')).toBe(
      '/node_modules/\nprototype-lab-dist/\n',
    )
    expect(addPrototypeLabTab(scenario, project)).toEqual([])
  })
})

describe('a refused run', () => {
  it('says which environment checks failed, from the newest run’s job log', () => {
    const project = mkdtempSync(join(tmpdir(), 'vinta-e2e-refused-'))
    temps.push(project)
    const run = join(project, '.vinta-ai-maestro', 'runs', 'plan-abc')
    mkdirSync(run, { recursive: true })
    writeFileSync(
      join(run, 'job.log'),
      [
        'vinta-ai-maestro doctor',
        '  PASS  git: 2.54.0',
        '  FAIL  disk: 6 new worktrees need 2.2 GiB, only 271 MiB free',
        '        fix: free 2.0 GiB on the volume holding the lanes',
        '1 failed, 0 warned, 1 passed',
      ].join('\n'),
    )
    expect(refusalReasons(project)).toBe(
      'FAIL  disk: 6 new worktrees need 2.2 GiB, only 271 MiB free; fix: free 2.0 GiB on the volume holding the lanes',
    )
  })

  it('notices a refusal only in a run asked for since', () => {
    const project = mkdtempSync(join(tmpdir(), 'vinta-e2e-refused-since-'))
    temps.push(project)
    const runs = join(project, '.vinta-ai-maestro', 'runs')
    const write = (name: string, text: string): void => {
      mkdirSync(join(runs, name), { recursive: true })
      writeFileSync(join(runs, name, 'job.log'), text)
    }
    expect(runDirectories(project)).toEqual(new Set())
    write(
      'old',
      'vinta-ai-maestro: refusing to start — this environment cannot run this workflow.\n',
    )
    const before = runDirectories(project)
    expect(refusedSince(project, before)).toBe(false)
    write('started', 'vinta-ai-maestro doctor\n  PASS  git: 2.54.0\n')
    expect(refusedSince(project, before)).toBe(false)
    write(
      'refused',
      '  FAIL  disk: short\nvinta-ai-maestro: refusing to start — this environment cannot run this workflow.\n',
    )
    expect(refusedSince(project, before)).toBe(true)
  })

  it('points at the logs when there is no job log', () => {
    expect(refusalReasons(join(tmpdir(), 'vinta-e2e-no-such-project'))).toMatch(/desktop\.log/)
  })
})
