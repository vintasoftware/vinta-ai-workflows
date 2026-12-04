/**
 * `ui --announce` and `ui --pair` (§25), and the mDNS publisher behind the
 * first.
 *
 * `bonjour-service` is replaced with a recorder, so nothing is multicast on
 * the network the suite runs on; what is asserted is what would have been
 * published, when it is republished, and that it is withdrawn.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface Published {
  readonly options: { name: string; type: string; protocol?: string; port: number; txt?: Record<string, string>; probe?: boolean }
  stopped: boolean
}

const bonjour = vi.hoisted(() => ({
  published: [] as Published[],
  unpublished: 0,
  destroyed: 0,
}))

vi.mock('bonjour-service', () => {
  class Bonjour {
    publish(options: Published['options']) {
      const record: Published = { options, stopped: false }
      bonjour.published.push(record)
      return {
        on: () => {},
        stop: (callback?: () => void) => {
          record.stopped = true
          callback?.()
        },
      }
    }
    unpublishAll(callback?: () => void) {
      bonjour.unpublished += 1
      for (const record of bonjour.published) record.stopped = true
      callback?.()
    }
    destroy(callback?: () => void) {
      bonjour.destroyed += 1
      callback?.()
    }
  }
  return { Bonjour, default: Bonjour }
})

import { SERVE_USAGE, serveCommand } from '../src/cli/serve.ts'
import type { Io } from '../src/cli/io.ts'
import { OK } from '../src/cli/io.ts'
import { announceService, type Daemon } from '../src/daemon/index.ts'

const temps: string[] = []
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  bonjour.published.length = 0
  bonjour.unpublished = 0
  bonjour.destroyed = 0
})

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function makeTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-devices-cli-'))
  temps.push(dir)
  return dir
}

function recorder(): { io: Io; out: string[]; err: string[]; all: () => string[] } {
  const out: string[] = []
  const err: string[] = []
  return {
    io: { out: (line) => out.push(line), err: (line) => err.push(line), confirm: async () => false },
    out,
    err,
    all: () => [...out, ...err],
  }
}

async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('announceService', () => {
  it('publishes _vinta-maestro._tcp with the TXT record, and never a secret', async () => {
    const announcement = announceService({
      project: 'acme',
      hostname: 'studio',
      port: 4321,
      version: '1.2.3',
      liveRuns: () => 0,
    })
    cleanups.push(() => announcement.stop())

    expect(bonjour.published).toHaveLength(1)
    expect(bonjour.published[0]?.options).toEqual({
      name: 'acme on studio',
      type: 'vinta-maestro',
      protocol: 'tcp',
      port: 4321,
      txt: { v: '1', ver: '1.2.3', proj: 'acme', runs: '0' },
      probe: true,
    })
  })

  it('republishes when the live-run count changes, and withdraws on stop', async () => {
    let live = 0
    const announcement = announceService({
      project: 'acme',
      hostname: 'studio',
      port: 4321,
      version: '1.2.3',
      liveRuns: () => live,
      pollMs: 5,
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    // Unchanged: nothing is republished.
    expect(bonjour.published).toHaveLength(1)

    live = 2
    await until(() => bonjour.published.length === 2)
    expect(bonjour.published[0]?.stopped).toBe(true)
    expect(bonjour.published[1]?.options.txt).toEqual({ v: '1', ver: '1.2.3', proj: 'acme', runs: '2' })
    // The name was ours a moment ago, so it is not probed again.
    expect(bonjour.published[1]?.options.probe).toBe(false)

    await announcement.stop()
    expect(bonjour.unpublished).toBe(1)
    expect(bonjour.destroyed).toBe(1)
    expect(bonjour.published.every((record) => record.stopped)).toBe(true)
  })
})

/** Runs `ui`, captures the daemon, and lets it shut down at once. */
async function serve(argv: readonly string[]): Promise<{ code: number; io: ReturnType<typeof recorder>; daemon: Daemon }> {
  const io = recorder()
  let captured: Daemon | null = null
  const code = await serveCommand(argv, io.io, {
    wait: async (daemon) => {
      captured = daemon
    },
  })
  if (captured === null) throw new Error('ui never started a daemon')
  return { code, io, daemon: captured }
}

describe('vinta-ai-maestro ui --announce', () => {
  it('binds 0.0.0.0 with the --host warning, publishes the port, and withdraws on the way out', async () => {
    const dir = makeTemp()
    const { code, io, daemon } = await serve(['--repo', dir, '--announce'])

    expect(code).toBe(OK)
    expect(daemon.host).toBe('0.0.0.0')
    expect(io.err.join('\n')).toContain('reachable from other machines')
    expect(bonjour.published).toHaveLength(1)
    expect(bonjour.published[0]?.options).toMatchObject({
      type: 'vinta-maestro',
      port: daemon.port,
      txt: { v: '1', proj: basename(dir), runs: '0' },
    })
    expect(bonjour.published[0]?.options.name).toMatch(new RegExp(`^${basename(dir)} on `))
    expect(JSON.stringify(bonjour.published)).not.toContain(daemon.token)
    // Withdrawn when the ui stopped.
    expect(bonjour.unpublished).toBe(1)
    expect(bonjour.destroyed).toBe(1)
    // The token is still on exactly one line.
    expect(io.all().filter((line) => line.includes(daemon.token))).toHaveLength(1)
  })

  it('keeps a host that was named', async () => {
    const dir = makeTemp()
    const { daemon, io } = await serve(['--repo', dir, '--announce', '--host', '127.0.0.1'])
    expect(daemon.host).toBe('127.0.0.1')
    expect(io.err.join('\n')).not.toContain('reachable from other machines')
    expect(bonjour.published).toHaveLength(1)
  })

  it('publishes nothing without the flag', async () => {
    await serve(['--repo', makeTemp()])
    expect(bonjour.published).toEqual([])
  })
})

describe('vinta-ai-maestro ui --pair', () => {
  it('prints a QR and the expiry on stdout, and says loopback is out of a phone’s reach', async () => {
    const dir = makeTemp()
    const { code, io, daemon } = await serve(['--repo', dir, '--pair'])

    expect(code).toBe(OK)
    const out = io.out.join('\n')
    expect(out).toContain('Scan this with the Maestro app')
    expect(out).toMatch(/Or paste this link into the app: vinta-maestro:\/\/pair\?v=1&code=/)
    // A unicode QR: half-block characters, many lines of them.
    expect(io.out.filter((line) => /[█▀▄]/.test(line)).length).toBeGreaterThan(10)
    expect(out).toMatch(/expires at \d\d:\d\d:\d\d/)
    expect(io.err.join('\n')).toContain('a phone on the network cannot reach')
    // The QR is not the token, and the token is still on one line.
    expect(io.all().filter((line) => line.includes(daemon.token))).toHaveLength(1)
    expect(io.err.some((line) => line.includes(daemon.token))).toBe(false)
  })

  it('has no loopback note when announcing', async () => {
    const { io } = await serve(['--repo', makeTemp(), '--announce', '--pair'])
    expect(io.err.join('\n')).not.toContain('a phone on the network cannot reach')
    expect(io.out.join('\n')).toContain('Scan this with the Maestro app')
  })

  it('documents both flags', () => {
    expect(SERVE_USAGE).toContain('[--announce] [--pair]')
    expect(SERVE_USAGE).toContain('--announce     Publish this ui')
    expect(SERVE_USAGE).toContain('--pair         Open a pairing window')
  })
})
