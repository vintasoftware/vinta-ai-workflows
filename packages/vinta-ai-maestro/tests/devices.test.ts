/**
 * §25's devices, driven over a real socket: discovery's `GET /api/hello`,
 * pairing end to end, the device token's reach — directly and through `ui`'s
 * forwarding to a run's job — revocation, and what reaches the disk and the
 * log.
 *
 * The phone is played by `fetch` and `ws`, with the same requests the app
 * sends. Time is moved with Vitest's fake `Date` only, so sockets and polls
 * keep real timers.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

import { startDaemon, type Daemon } from '../src/daemon/index.ts'
import type { DaemonRun } from '../src/daemon/control.ts'
import {
  DeviceListResponseSchema,
  DeviceSelfSchema,
  HelloResponseSchema,
  PairClaimResponseSchema,
  OpenPairingResponseSchema,
  PairingStateSchema,
  PairingWindowSchema,
  PairTokenResponseSchema,
  type PairingWindow,
  type PairTokenResponse,
} from '../src/daemon/device-wire.ts'
import { DEVICES_FILE, DeviceRegistry, deviceMayReach, RATE_LIMITS } from '../src/daemon/devices.ts'
import { BYTEWORDS, bytewords } from '../src/daemon/bytewords.ts'
import { takeovers, type TakeoverTarget } from '../src/daemon/pty.ts'
import { openJournal, type Journal } from '../src/journal/journal.ts'
import { createLogger, createMemorySink, type Logger } from '../src/log/index.ts'
import { WorkflowSchema, type Workflow } from '../src/types.ts'

const RUN_ID = 'run-1'

const SOLO = {
  states: [
    {
      id: 'work',
      name: 'Work',
      position: { x: 0, y: 0 },
      onEnter: [{ id: 'e-work', definitionId: 'spawn_agent', params: { role: 'implementer' } }],
    },
    { id: 'done', name: 'Done', position: { x: 200, y: 0 }, data: { outcome: 'done' } },
  ],
  transitions: [{ id: 't-done', from: 'work', to: 'done' }],
  initialStateIds: ['work'],
  finalStateIds: ['done'],
}

function makeWorkflow(): Workflow {
  return WorkflowSchema.parse({
    schema_version: 1,
    id: 'devices-flow',
    base_branch: 'main',
    defaults: { harness: 'claude-code', model: 'opus', pipeline: 'solo' },
    resources: { lane: { capacity: 2, kind: 'worktree' } },
    nodes: [{ id: 'a', name: 'A', prompt_ref: 'plan.md#a' }],
    pipelines: { solo: SOLO },
  })
}

// ---------------------------------------------------------------------------
// Rig
// ---------------------------------------------------------------------------

interface Rig {
  readonly daemon: Daemon
  readonly journal: Journal
  readonly devices: DeviceRegistry | null
  readonly dir: string
  /** Every operation that reached the run's host, in order. */
  readonly calls: string[]
}

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface RigOptions {
  /** A `ui`: holds the devices and forwards the run to `upstream`. */
  readonly upstream?: Daemon
  /** A job: hosts the run, holds no devices. */
  readonly job?: boolean
  readonly logger?: Logger
  readonly onSecret?: (value: string) => void
}

async function rig(options: RigOptions = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), 'vinta-ai-maestro-devices-'))
  const journal = openJournal(dir)
  journal.createRun(RUN_ID, makeWorkflow())
  journal.append({ runId: RUN_ID, nodeId: 'a', type: 'node_status', payload: { status: 'running' } })

  const calls: string[] = []
  const devices =
    options.job === true
      ? null
      : new DeviceRegistry({
          stateRoot: journal.root,
          project: 'acme',
          version: '1.2.3',
          ...(options.logger === undefined ? {} : { logger: options.logger }),
          ...(options.onSecret === undefined ? {} : { onSecret: options.onSecret }),
          hostname: () => 'studio.local',
        })
  const upstream = options.upstream
  const daemon = await startDaemon({
    journal,
    pollMs: 5,
    warn: () => {},
    ...(devices === null ? {} : { devices }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(upstream === undefined ? {} : { upstream: () => ({ url: upstream.url, token: upstream.token }) }),
  })

  // A `ui` hosts no runs of its own: everything addressed to one is the job's.
  if (upstream === undefined) {
    const run: DaemonRun = {
      runId: RUN_ID,
      control: {
        statuses: { a: 'running' },
        answer: () => {
          calls.push('answer')
        },
        addContext: () => {
          calls.push('addContext')
        },
        redirect: () => {
          calls.push('redirect')
        },
        pause: () => {
          calls.push('pause')
        },
        abortNode: () => {
          calls.push('abortNode')
        },
      },
      pools: { capacity: () => 1, held: () => 0, waiting: 0 },
      admission: { ceiling: () => 1, inFlight: () => 0, wakeAt: () => undefined },
      halt: async (mode) => {
        calls.push(`halt:${mode}`)
      },
    }
    daemon.register(run)
  }

  cleanups.push(async () => {
    await daemon.close()
    journal.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { daemon, journal, devices, dir, calls }
}

interface Result {
  readonly status: number
  readonly body: unknown
  readonly headers: Headers
}

async function call(
  daemon: Daemon,
  path: string,
  options: { readonly method?: string; readonly token?: string | null; readonly body?: unknown } = {},
): Promise<Result> {
  const token = options.token === undefined ? daemon.token : options.token
  const response = await fetch(`${daemon.url}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text === '' ? null : JSON.parse(text), headers: response.headers }
}

const PHONE = { name: 'Ana’s iPhone', platform: 'ios', model: 'iPhone 16' }
const NONCE = 'phone-nonce-0123456789'

const invalid = { error: 'pairing_invalid', issues: null }
const closed = { error: 'pairing_closed', issues: null }
const forbidden = { error: 'device_forbidden', issues: null }

async function openWindow(daemon: Daemon): Promise<PairingWindow> {
  const opened = await call(daemon, '/api/devices/pairings', { method: 'POST' })
  expect(opened.status).toBe(201)
  return PairingWindowSchema.parse(opened.body)
}

function claim(daemon: Daemon, code: string, nonce = NONCE, device: object = PHONE): Promise<Result> {
  return call(daemon, '/api/pair', { method: 'POST', token: null, body: { code, nonce, device } })
}

function collect(daemon: Daemon, code: string, nonce = NONCE): Promise<Result> {
  return call(daemon, '/api/pair/token', { method: 'POST', token: null, body: { code, nonce } })
}

/** The whole pairing, as the page and the phone do it. */
async function pair(daemon: Daemon, device: object = PHONE): Promise<PairTokenResponse> {
  const window = await openWindow(daemon)
  expect((await claim(daemon, window.code, NONCE, device)).status).toBe(202)
  expect((await call(daemon, `/api/devices/pairings/${window.id}/confirm`, { method: 'POST' })).status).toBe(200)
  const collected = await collect(daemon, window.code)
  expect(collected.status).toBe(200)
  return PairTokenResponseSchema.parse(collected.body)
}

function expectedWords(code: string, nonce: string): string[] {
  const hash = createHash('sha256').update(`${code}:${nonce}`, 'utf8').digest()
  return [...hash.subarray(0, 4)].map((byte) => BYTEWORDS[byte]) as string[]
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe('GET /api/hello', () => {
  it('answers without a token, with the TXT record’s facts', async () => {
    const r = await rig()
    const hello = await call(r.daemon, '/api/hello', { token: null })
    expect(hello.status).toBe(200)
    expect(HelloResponseSchema.parse(hello.body)).toEqual({ protocol: 1, project: 'acme', version: '1.2.3' })
  })

  it('is rate limited per remote address', async () => {
    const r = await rig()
    for (let i = 0; i < RATE_LIMITS.hello; i++) {
      expect((await call(r.daemon, '/api/hello', { token: null })).status).toBe(200)
    }
    const limited = await call(r.daemon, '/api/hello', { token: null })
    expect(limited.status).toBe(429)
    expect(limited.body).toEqual({ error: 'rate_limited', issues: null })
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('is not there on a daemon that holds no devices, a run’s job', async () => {
    const job = await rig({ job: true })
    expect((await call(job.daemon, '/api/hello', { token: null })).status).toBe(401)
  })
})

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

describe('pairing', () => {
  it('opens, is claimed, confirmed, and hands the token over exactly once', async () => {
    const r = await rig()
    const window = await openWindow(r.daemon)
    expect(window.expiresAt - Date.now()).toBeGreaterThan(4 * 60_000)
    expect(Buffer.from(window.code, 'base64url')).toHaveLength(32)

    const uri = new URL(window.uri)
    expect(uri.protocol).toBe('vinta-maestro:')
    expect(uri.host).toBe('pair')
    expect(uri.searchParams.get('v')).toBe('1')
    expect(uri.searchParams.get('code')).toBe(window.code)
    expect(uri.searchParams.get('project')).toBe('acme')
    expect(uri.searchParams.get('port')).toBe(String(r.daemon.port))
    // Bound to loopback, so loopback is the one address it can offer.
    expect(uri.searchParams.getAll('addr')).toEqual(['127.0.0.1'])

    const waiting = await call(r.daemon, `/api/devices/pairings/${window.id}`)
    expect(PairingStateSchema.parse(waiting.body)).toMatchObject({ state: 'waiting', device: null, words: null })

    const claimed = await claim(r.daemon, window.code)
    expect(claimed.status).toBe(202)
    const answer = PairClaimResponseSchema.parse(claimed.body)
    expect(answer).toEqual({ pairing: window.id, words: expectedWords(window.code, NONCE) })

    expect(await collect(r.daemon, window.code)).toMatchObject({ status: 202, body: { state: 'pending' } })

    const shown = PairingStateSchema.parse((await call(r.daemon, `/api/devices/pairings/${window.id}`)).body)
    expect(shown).toMatchObject({
      state: 'claimed',
      device: { name: PHONE.name, platform: 'ios', model: 'iPhone 16' },
      words: answer.words,
    })

    const confirmed = await call(r.daemon, `/api/devices/pairings/${window.id}/confirm`, { method: 'POST' })
    expect(confirmed.status).toBe(200)
    expect(PairingStateSchema.parse(confirmed.body).state).toBe('confirmed')

    const collected = await collect(r.daemon, window.code)
    expect(collected.status).toBe(200)
    const { token, device } = PairTokenResponseSchema.parse(collected.body)
    expect(token).toMatch(/^vmd_[A-Za-z0-9_-]{43}$/)
    expect(device).toMatchObject({ name: PHONE.name, platform: 'ios', model: 'iPhone 16', revokedAt: null })

    // Once, and the window is closed.
    expect(await collect(r.daemon, window.code)).toMatchObject({ status: 410, body: closed })
    expect((await call(r.daemon, `/api/devices/pairings/${window.id}`)).body).toMatchObject({
      state: 'closed',
      reason: 'paired',
    })

    const self = await call(r.daemon, '/api/devices/self', { token })
    expect(DeviceSelfSchema.parse(self.body)).toEqual({
      id: device.id,
      name: PHONE.name,
      project: 'acme',
      version: '1.2.3',
      protocol: 1,
    })

    const listed = DeviceListResponseSchema.parse((await call(r.daemon, '/api/devices')).body)
    expect(listed.devices).toEqual([device])
    expect(JSON.stringify(listed)).not.toContain('digest')
  })

  it('draws the same words from the same code and nonce, and different ones from another nonce', async () => {
    const code = 'A'.repeat(43)
    const words = expectedWords(code, NONCE)
    expect(words).toHaveLength(4)
    const hash = createHash('sha256').update(`${code}:${NONCE}`).digest()
    expect(bytewords(hash.subarray(0, 4))).toEqual(words)
    expect(expectedWords(code, `${NONCE}x`)).not.toEqual(words)
  })

  it('answers a wrong, used, cancelled, expired or second claim the same 401', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const r = await rig()

    // No window at all.
    expect(await claim(r.daemon, 'nothing-open')).toMatchObject({ status: 401, body: invalid })

    const first = await openWindow(r.daemon)
    expect(await claim(r.daemon, 'wrong-code')).toMatchObject({ status: 401, body: invalid })

    // Opening another cancels the first.
    const second = await openWindow(r.daemon)
    expect(await claim(r.daemon, first.code)).toMatchObject({ status: 401, body: invalid })
    expect((await call(r.daemon, `/api/devices/pairings/${first.id}`)).status).toBe(404)

    // One claim per window.
    expect((await claim(r.daemon, second.code)).status).toBe(202)
    expect(await claim(r.daemon, second.code, 'another-phone-nonce')).toMatchObject({ status: 401, body: invalid })

    // Expired.
    const third = await openWindow(r.daemon)
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1)
    expect(await claim(r.daemon, third.code)).toMatchObject({ status: 401, body: invalid })

    // Used.
    const fourth = await openWindow(r.daemon)
    expect((await claim(r.daemon, fourth.code)).status).toBe(202)
    await call(r.daemon, `/api/devices/pairings/${fourth.id}/confirm`, { method: 'POST' })
    expect((await collect(r.daemon, fourth.code)).status).toBe(200)
    expect(await claim(r.daemon, fourth.code)).toMatchObject({ status: 401, body: invalid })

    // And a token poll that does not match the claim is the same refusal.
    const fifth = await openWindow(r.daemon)
    expect(await collect(r.daemon, fifth.code)).toMatchObject({ status: 401, body: invalid })
    expect((await claim(r.daemon, fifth.code)).status).toBe(202)
    expect(await collect(r.daemon, fifth.code, 'not-the-claims-nonce')).toMatchObject({ status: 401, body: invalid })
  })

  it('keeps one window at a time', async () => {
    const r = await rig()
    const first = await openWindow(r.daemon)
    const second = await openWindow(r.daemon)
    expect(second.code).not.toBe(first.code)
    expect((await claim(r.daemon, first.code)).status).toBe(401)
    expect((await claim(r.daemon, second.code)).status).toBe(202)
  })

  it('closes a window after five minutes, claimed or not', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const r = await rig()
    const window = await openWindow(r.daemon)
    expect((await claim(r.daemon, window.code)).status).toBe(202)

    vi.setSystemTime(Date.now() + 4 * 60_000)
    expect((await collect(r.daemon, window.code)).status).toBe(202)

    vi.setSystemTime(Date.now() + 60_000 + 1)
    expect(await collect(r.daemon, window.code)).toMatchObject({ status: 410, body: closed })
    expect((await call(r.daemon, `/api/devices/pairings/${window.id}`)).body).toMatchObject({
      state: 'closed',
      reason: 'expired',
    })
    // Too late to confirm.
    expect((await call(r.daemon, `/api/devices/pairings/${window.id}/confirm`, { method: 'POST' })).status).toBe(410)
  })

  it('names the open window to the operator, whoever opened it, and never its code', async () => {
    const r = await rig()
    const none = await call(r.daemon, '/api/devices/pairings')
    expect(OpenPairingResponseSchema.parse(none.body)).toEqual({ pairing: null })

    const window = await openWindow(r.daemon)
    expect(OpenPairingResponseSchema.parse((await call(r.daemon, '/api/devices/pairings')).body).pairing).toMatchObject({
      id: window.id,
      state: 'waiting',
    })
    expect((await claim(r.daemon, window.code)).status).toBe(202)
    const open = await call(r.daemon, '/api/devices/pairings')
    expect(OpenPairingResponseSchema.parse(open.body).pairing).toMatchObject({ id: window.id, state: 'claimed' })
    expect(JSON.stringify(open.body)).not.toContain(window.code)

    // Found this way, it is confirmed the usual way.
    expect((await call(r.daemon, `/api/devices/pairings/${window.id}/confirm`, { method: 'POST' })).status).toBe(200)
    expect((await collect(r.daemon, window.code)).status).toBe(200)
    expect(OpenPairingResponseSchema.parse((await call(r.daemon, '/api/devices/pairings')).body)).toEqual({ pairing: null })

    // The operator's alone.
    expect((await call(r.daemon, '/api/devices/pairings', { token: null })).status).toBe(401)
    expect((await call(r.daemon, '/api/devices/pairings', { token: r.daemon.coordinatorToken })).status).toBe(403)
  })

  it('refuses: the phone is told the window closed and gets no token', async () => {
    const r = await rig()
    const window = await openWindow(r.daemon)
    expect((await claim(r.daemon, window.code)).status).toBe(202)
    const refused = await call(r.daemon, `/api/devices/pairings/${window.id}`, { method: 'DELETE' })
    expect(PairingStateSchema.parse(refused.body)).toMatchObject({ state: 'closed', reason: 'refused' })
    expect(await collect(r.daemon, window.code)).toMatchObject({ status: 410, body: closed })
    expect(DeviceListResponseSchema.parse((await call(r.daemon, '/api/devices')).body).devices).toEqual([])
  })

  it('will not confirm a window nobody claimed', async () => {
    const r = await rig()
    const window = await openWindow(r.daemon)
    const early = await call(r.daemon, `/api/devices/pairings/${window.id}/confirm`, { method: 'POST' })
    expect(early).toMatchObject({ status: 409, body: { error: 'pairing_not_claimed' } })
    expect((await call(r.daemon, '/api/devices/pairings/nope/confirm', { method: 'POST' })).status).toBe(404)
  })

  it('is the operator’s to open and decide, not a phone’s', async () => {
    const r = await rig()
    expect((await call(r.daemon, '/api/devices/pairings', { method: 'POST', token: null })).status).toBe(401)
    expect((await call(r.daemon, '/api/devices/pairings', { method: 'POST', token: r.daemon.coordinatorToken })).status).toBe(403)
    expect((await call(r.daemon, '/api/devices/pairings', { method: 'POST', token: r.daemon.agentToken })).status).toBe(403)
  })

  it('rate limits the claim and the token poll per remote address', async () => {
    const r = await rig()
    for (let i = 0; i < RATE_LIMITS.pair; i++) expect((await claim(r.daemon, 'guess')).status).toBe(401)
    expect(await claim(r.daemon, 'guess')).toMatchObject({ status: 429, body: { error: 'rate_limited' } })

    for (let i = 0; i < RATE_LIMITS.token; i++) expect((await collect(r.daemon, 'guess')).status).toBe(401)
    expect((await collect(r.daemon, 'guess')).status).toBe(429)
  })

  it('takes the limit off once its minute has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const r = await rig()
    for (let i = 0; i < RATE_LIMITS.pair; i++) await claim(r.daemon, 'guess')
    expect((await claim(r.daemon, 'guess')).status).toBe(429)
    vi.setSystemTime(Date.now() + 60_001)
    expect((await claim(r.daemon, 'guess')).status).toBe(401)
  })
})

// ---------------------------------------------------------------------------
// The device token
// ---------------------------------------------------------------------------

describe('a device token', () => {
  /** What the device token is refused (§25.3), as method and path. */
  const denied: readonly (readonly [string, string, unknown?])[] = [
    ['GET', '/api/devices'],
    ['POST', '/api/devices/pairings'],
    ['GET', '/api/devices/pairings/x'],
    ['POST', '/api/devices/pairings/x/confirm'],
    ['DELETE', '/api/devices/pairings/x'],
    ['DELETE', '/api/devices/x'],
    ['POST', `/api/runs/${RUN_ID}/exec`, { target: 'a', command: 'ls' }],
    ['GET', `/api/runs/${RUN_ID}/exec`],
    ['DELETE', `/api/runs/${RUN_ID}/exec/x`],
    ['POST', `/api/runs/${RUN_ID}/%65xec`, { target: 'a', command: 'ls' }],
    ['POST', `/api/runs/${RUN_ID}/amend`, {}],
    ['PUT', '/api/workflows/devices-flow', {}],
    ['PUT', '/api/settings', {}],
    ['POST', `/api/runs/${RUN_ID}/leases`, { resources: ['lane'], holderNode: 'a' }],
    ['PUT', `/api/runs/${RUN_ID}/leases/l`],
    ['DELETE', `/api/runs/${RUN_ID}/leases/l`],
    ['POST', `/api/runs/${RUN_ID}/gates`, { gate: 'unit', holderNode: 'a' }],
    ['POST', `/api/runs/${RUN_ID}/permission`, {}],
    ['POST', `/api/runs/${RUN_ID}/guard`, {}],
    ['POST', '/api/open-link', {}],
    ['POST', '/api/authoring/setup/install', { tool: 'claude-code', apply: false }],
  ]

  it('reaches the reads and the §9 operations the operator does', async () => {
    const r = await rig()
    const { token } = await pair(r.daemon)
    expect((await call(r.daemon, '/api/runs', { token })).status).toBe(200)
    expect((await call(r.daemon, `/api/runs/${RUN_ID}`, { token })).status).toBe(200)
    expect((await call(r.daemon, '/api/logs', { token })).status).toBe(200)
    // Not bootstrapped, which is the route's own answer and not the door's.
    expect((await call(r.daemon, '/api/settings', { token })).status).toBe(404)
    const steered = await call(r.daemon, `/api/runs/${RUN_ID}/nodes/a/context`, {
      method: 'POST',
      token,
      body: { text: 'also cover the empty case' },
    })
    expect(steered.status).toBe(200)
    expect((await call(r.daemon, `/api/runs/${RUN_ID}/pause`, { method: 'POST', token, body: {} })).status).toBe(202)
    expect(r.calls).toEqual(['addContext', 'halt:paused'])
  })

  for (const [method, path, body] of denied) {
    it(`is refused ${method} ${path.replace(`/api/runs/${RUN_ID}`, '/api/runs/:runId')}`, async () => {
      const r = await rig()
      const { token } = await pair(r.daemon)
      const refused = await call(r.daemon, path, { method, token, ...(body === undefined ? {} : { body }) })
      expect(refused).toMatchObject({ status: 403, body: forbidden })
      expect(r.calls).toEqual([])
    })
  }

  it('is not a token anywhere else: a made-up one is 401', async () => {
    const r = await rig()
    expect((await call(r.daemon, '/api/runs', { token: `vmd_${'x'.repeat(43)}` })).status).toBe(401)
  })

  it('is held to the same rule before ui forwards it to a run’s job', async () => {
    const job = await rig({ job: true })
    const ui = await rig({ upstream: job.daemon })
    const { token } = await pair(ui.daemon)

    // Allowed: forwarded with the job's operator token, and it lands.
    const steered = await call(ui.daemon, `/api/runs/${RUN_ID}/nodes/a/context`, {
      method: 'POST',
      token,
      body: { text: 'x' },
    })
    expect(steered.status).toBe(200)
    expect(job.calls).toEqual(['addContext'])

    // Refused at ui, by ui: the job would have accepted ui's token.
    for (const path of [`/api/runs/${RUN_ID}/exec`, `/api/runs/${RUN_ID}/%65xec`, `/api/runs/${RUN_ID}/amend`]) {
      const refused = await call(ui.daemon, path, { method: 'POST', token, body: { target: 'a', command: 'ls' } })
      expect(refused, path).toMatchObject({ status: 403, body: forbidden })
    }
    expect(job.calls).toEqual(['addContext'])

    // A job holds no devices, so a device's token is nothing there.
    expect((await call(job.daemon, `/api/runs/${RUN_ID}`, { token })).status).toBe(401)
  })

  it('survives a restart of ui: the record is on disk, the token is not', async () => {
    const r = await rig()
    const { token, device } = await pair(r.daemon)

    const path = join(r.journal.root, DEVICES_FILE)
    const text = readFileSync(path, 'utf8')
    expect(text).not.toContain(token)
    expect(text).toContain(createHash('sha256').update(token).digest('hex'))
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)

    const reopened = new DeviceRegistry({ stateRoot: r.journal.root, project: 'acme', version: '1.2.3' })
    expect(reopened.authenticate(token)?.id).toBe(device.id)
    expect(reopened.authenticate(`${token}x`)).toBe(null)
  })

  it('writes lastSeenAt at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const r = await rig()
    const { token, device } = await pair(r.daemon)
    const seen = (): number =>
      (JSON.parse(readFileSync(join(r.journal.root, DEVICES_FILE), 'utf8')) as { devices: { lastSeenAt: number }[] })
        .devices[0]?.lastSeenAt ?? -1

    expect(seen()).toBe(device.pairedAt)
    vi.setSystemTime(device.pairedAt + 30_000)
    await call(r.daemon, '/api/runs', { token })
    expect(seen()).toBe(device.pairedAt)
    vi.setSystemTime(device.pairedAt + 61_000)
    await call(r.daemon, '/api/runs', { token })
    expect(seen()).toBe(device.pairedAt + 61_000)
  })
})

describe('deviceMayReach', () => {
  it('lets self through and nothing else under /api/devices', () => {
    expect(deviceMayReach('GET', '/api/devices/self')).toBe(true)
    expect(deviceMayReach('DELETE', '/api/devices/self')).toBe(false)
    expect(deviceMayReach('GET', '/api/devices')).toBe(false)
    expect(deviceMayReach('GET', '/API/DEVICES')).toBe(false)
    expect(deviceMayReach('GET', '/api/runs/r/exec/')).toBe(false)
    expect(deviceMayReach('PUT', '/api/settings/')).toBe(false)
    expect(deviceMayReach('GET', '/api/settings')).toBe(true)
    expect(deviceMayReach('POST', '/api/settings/check')).toBe(true)
    expect(deviceMayReach('GET', '/api/workflows/x')).toBe(true)
    expect(deviceMayReach('POST', '/api/runs/r/gates/g/invalidate')).toBe(true)
    expect(deviceMayReach('POST', '/api/runs/r/nodes/a/answer')).toBe(true)
    expect(deviceMayReach('POST', '/api/open-link')).toBe(false)
    expect(deviceMayReach('POST', '/api/authoring/setup/install')).toBe(false)
    expect(deviceMayReach('GET', '/api/attention')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// The socket
// ---------------------------------------------------------------------------

interface Client {
  readonly socket: WebSocket
  readonly opened: Promise<number>
  readonly closed: Promise<number>
  frames(): { channel?: string; type?: string; reason?: string }[]
}

function connect(daemon: Daemon, token: string): Client {
  const socket = new WebSocket(`${daemon.url.replace('http', 'ws')}/ws?run=${RUN_ID}&token=${encodeURIComponent(token)}`)
  const frames: { channel?: string }[] = []
  socket.on('message', (raw) => frames.push(JSON.parse(String(raw)) as { channel?: string }))
  const opened = new Promise<number>((resolve, reject) => {
    socket.once('open', () => resolve(101))
    socket.once('unexpected-response', (request, response) => {
      response.resume()
      request.destroy()
      resolve(response.statusCode ?? 0)
    })
    socket.once('error', reject)
  })
  const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)))
  cleanups.push(() => {
    socket.terminate()
  })
  return { socket, opened, closed, frames: () => frames }
}

async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** A takeover target on node `a` that records how far an attach got. */
function offerTakeover(): string[] {
  const reached: string[] = []
  const target: TakeoverTarget = {
    adapter: {
      id: 'claude-code',
      capabilities: { pty: true } as TakeoverTarget['adapter']['capabilities'],
      attachPty: async () => {
        reached.push('attachPty')
        throw new Error('no terminal in this test')
      },
    },
    sessionId: 'sess-1',
    cwd: tmpdir(),
    interrupt: async () => {
      reached.push('interrupt')
    },
    resume: async () => {},
  }
  cleanups.push(takeovers.offer(RUN_ID, 'a', target))
  return reached
}

const ATTACH = JSON.stringify({ channel: 'pty', type: 'attach', nodeId: 'a', cols: 80, rows: 24 })

describe('a device’s socket', () => {
  it('carries events, and a pty frame on it is refused and spawns nothing', async () => {
    const r = await rig()
    const reached = offerTakeover()
    const { token } = await pair(r.daemon)

    const device = connect(r.daemon, token)
    expect(await device.opened).toBe(101)
    await until(() => device.frames().some((frame) => frame.channel === 'events'))
    device.socket.send(ATTACH)
    await until(() => device.frames().some((frame) => frame.channel === 'pty'))
    expect(device.frames().find((frame) => frame.channel === 'pty')).toEqual({
      channel: 'pty',
      type: 'error',
      reason: 'device_forbidden',
    })
    expect(reached).toEqual([])

    // The operator's socket on the same daemon does reach the takeover, so the
    // refusal above is the device's and not the rig's.
    const operator = connect(r.daemon, r.daemon.token)
    await operator.opened
    operator.socket.send(ATTACH)
    await until(() => operator.frames().some((frame) => frame.channel === 'pty'))
    expect(reached).toEqual(['interrupt', 'attachPty'])
  })

  it('is refused the terminal when ui relays it to a run’s job, too', async () => {
    const job = await rig({ job: true })
    const reached = offerTakeover()
    const ui = await rig({ upstream: job.daemon })
    const { token } = await pair(ui.daemon)

    const device = connect(ui.daemon, token)
    expect(await device.opened).toBe(101)
    // The job's events arrive through ui…
    await until(() => device.frames().some((frame) => frame.channel === 'events'))
    // …and none of the device's frames reach the job.
    device.socket.send(ATTACH)
    device.socket.send(JSON.stringify({ channel: 'pty', type: 'input', data: 'rm -rf .\r' }))
    await until(() => device.frames().filter((frame) => frame.channel === 'pty').length === 2)
    expect(device.frames().filter((frame) => frame.channel === 'pty')).toEqual([
      { channel: 'pty', type: 'error', reason: 'device_forbidden' },
      { channel: 'pty', type: 'error', reason: 'device_forbidden' },
    ])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reached).toEqual([])
  })

  it('is closed when the device is revoked, and the token is 401 after', async () => {
    const r = await rig()
    const { token, device } = await pair(r.daemon)
    const socket = connect(r.daemon, token)
    expect(await socket.opened).toBe(101)

    const revoked = await call(r.daemon, `/api/devices/${device.id}`, { method: 'DELETE' })
    expect(revoked.status).toBe(200)
    expect((revoked.body as { device: { revokedAt: number | null } }).device.revokedAt).not.toBe(null)
    expect(await socket.closed).toBe(1008)

    expect(await call(r.daemon, '/api/devices/self', { token })).toMatchObject({ status: 401 })
    expect(await call(r.daemon, '/api/runs', { token })).toMatchObject({ status: 401 })
    expect(await connect(r.daemon, token).opened).toBe(401)

    // The record stays, marked.
    const listed = DeviceListResponseSchema.parse((await call(r.daemon, '/api/devices')).body)
    expect(listed.devices[0]?.revokedAt).not.toBe(null)
    expect((await call(r.daemon, '/api/devices/nope', { method: 'DELETE' })).status).toBe(404)
  })

  it('is closed through ui’s relay too', async () => {
    const job = await rig({ job: true })
    const ui = await rig({ upstream: job.daemon })
    const { token, device } = await pair(ui.daemon)
    const socket = connect(ui.daemon, token)
    expect(await socket.opened).toBe(101)
    await call(ui.daemon, `/api/devices/${device.id}`, { method: 'DELETE' })
    expect(await socket.closed).toBe(1008)
  })
})

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

describe('secrets', () => {
  it('never writes a pairing code or a device token to the log', async () => {
    const sink = createMemorySink()
    const logger = createLogger({ sink, level: 'debug' })
    const r = await rig({ logger })
    const window = await openWindow(r.daemon)
    await claim(r.daemon, 'wrong')
    await claim(r.daemon, window.code)
    await call(r.daemon, `/api/devices/pairings/${window.id}/confirm`, { method: 'POST' })
    const { token, device } = PairTokenResponseSchema.parse((await collect(r.daemon, window.code)).body)
    await call(r.daemon, '/api/runs', { token })
    await call(r.daemon, `/api/runs/${RUN_ID}/exec`, { method: 'POST', token, body: {} })
    await call(r.daemon, `/api/devices/${device.id}`, { method: 'DELETE' })
    await call(r.daemon, '/api/runs', { token })

    const written = JSON.stringify(sink.records)
    expect(written).not.toContain(window.code)
    expect(written).not.toContain(token)
    // What is logged is the ids.
    expect(written).toContain(device.id)
    expect(written).toContain(window.id)
  })

  it('registers every code and token it mints as a secret', async () => {
    const secrets: string[] = []
    const r = await rig({ onSecret: (value) => secrets.push(value) })
    const window = await openWindow(r.daemon)
    await claim(r.daemon, window.code)
    await call(r.daemon, `/api/devices/pairings/${window.id}/confirm`, { method: 'POST' })
    const { token } = PairTokenResponseSchema.parse((await collect(r.daemon, window.code)).body)
    expect(secrets).toEqual([window.code, token])
  })
})

describe('the addresses a pairing offers', () => {
  it('lists every non-internal address and the .local name on a wildcard bind', () => {
    const registry = new DeviceRegistry({
      stateRoot: join(tmpdir(), 'unused-devices-root'),
      project: 'acme',
      version: '1',
      hostname: () => 'studio.local',
      interfaces: () => ({
        lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true } as never],
        en0: [
          { address: '192.168.1.20', family: 'IPv4', internal: false } as never,
          { address: 'fe80::1', family: 'IPv6', internal: false } as never,
          { address: '2001:db8::5', family: 'IPv6', internal: false } as never,
        ],
        utun3: [{ address: '100.64.0.7', family: 'IPv4', internal: false } as never],
      }),
    })
    registry.listening('0.0.0.0', 4321)
    expect(registry.addresses()).toEqual(['192.168.1.20', '100.64.0.7', 'studio.local'])
    registry.listening('::', 4321)
    expect(registry.addresses()).toEqual(['192.168.1.20', '100.64.0.7', '2001:db8::5', 'studio.local'])
    registry.listening('192.168.1.20', 4321)
    expect(registry.addresses()).toEqual(['192.168.1.20'])
  })
})

describe('the Bytewords list', () => {
  it('has 256 four-letter words, each told apart by its first and last letters', () => {
    expect(BYTEWORDS).toHaveLength(256)
    expect(BYTEWORDS.every((word) => /^[a-z]{4}$/.test(word))).toBe(true)
    expect(new Set(BYTEWORDS.map((word) => `${word[0]}${word[3]}`)).size).toBe(256)
  })

  it('reads one word per byte, as BCR-2020-012 lists them', () => {
    expect(bytewords([0xe5, 0x82, 0x94, 0xf2])).toEqual(['view', 'leaf', 'meow', 'whiz'])
    expect(bytewords([0x00, 0x00, 0xff, 0xff])).toEqual(['able', 'able', 'zoom', 'zoom'])
  })
})
