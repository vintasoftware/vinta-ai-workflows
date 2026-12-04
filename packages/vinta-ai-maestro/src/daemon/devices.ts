/**
 * Paired devices (§25): the pairing window, the device records, and the one
 * rule that says what a device token may reach.
 *
 * Only `ui` holds a registry. A run's job never sees a device: `ui` checks the
 * device's token and applies `deviceMayReach` before it forwards anything, and
 * forwards with the job's own token, as it does for the operator.
 *
 * The properties that matter, each a bug when absent:
 *
 * - **No token at rest.** `devices.json` holds each token's SHA-256 and
 *   nothing that could be presented in its place. The file is written whole to
 *   a temporary file and renamed over the old one, mode `0600`, so a crash
 *   mid-write leaves the previous file rather than half of one.
 * - **Constant time, over digests.** As `auth.ts`: every record's digest is
 *   compared, with no early exit, so a caller cannot time its way to which
 *   prefix of which device matched.
 * - **One window, one claim, one collection.** The code is never kept, only its
 *   digest. A claim against anything but an open, unclaimed window with that
 *   code is the same refusal, so a probe learns nothing about whether a window
 *   is open. The token exists in memory only between the operator's confirm and
 *   the phone's collection; it is minted at collection and handed over once.
 * - **Nothing secret reaches a log.** Codes and tokens are registered with
 *   `onSecret` (`redactValue` in `ui`) as they are minted, and the records this
 *   writes name the pairing and device ids and nothing else.
 *
 * Expiry is computed on read against `now`, not by timers: a window that ran
 * out is closed the first time anyone looks at it, and nothing has to be torn
 * down when `ui` stops.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname as osHostname, networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { getPath } from 'hono/utils/url'
import { z } from 'zod'
import { errorFields, nullLogger, type Logger } from '../log/index.ts'
import {
  DEVICE_PROTOCOL,
  DEVICE_TOKEN_PREFIX,
  PAIRING_TTL_MS,
  PAIRING_URI_SCHEME,
  PAIRING_WORD_COUNT,
  type ClaimingDevice,
  type DeviceRecord,
  type DeviceSelf,
  type HelloResponse,
  type PairClaimRequest,
  type PairClaimResponse,
  type PairingCloseReason,
  type PairingState,
  type PairingStateName,
  type PairingWindow,
  type PairTokenRequest,
  type PairTokenResponse,
} from './device-wire.ts'
import { bytewords } from './bytewords.ts'

/** The file under `.vinta-ai-maestro/` (§25.3). */
export const DEVICES_FILE = 'devices.json'

/** `lastSeenAt` is written at most this often per device (§25.3). */
export const LAST_SEEN_RESOLUTION_MS = 60_000

/** The rate limits on the routes that answer without a token, per remote address. */
export const RATE_LIMITS = {
  hello: 10,
  pair: 10,
  /** Polled while the operator decides: one a second is the pace the app is written to. */
  token: 60,
} as const
export type RateBucket = keyof typeof RATE_LIMITS
const RATE_WINDOW_MS = 60_000

const StoredDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  platform: z.string(),
  model: z.string().optional(),
  /** SHA-256 of the token, hex. The token itself is never written. */
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  pairedAt: z.number().int(),
  lastSeenAt: z.number().int(),
  revokedAt: z.number().int().optional(),
})
const DevicesFileSchema = z.object({ devices: z.array(StoredDeviceSchema) })
type StoredDevice = z.infer<typeof StoredDeviceSchema>

/** What a socket must offer to be closed on revocation. */
export interface ClosableSocket {
  close(code?: number, reason?: string): void
}

/** WebSocket close code for a revoked device: a policy violation, not an error. */
export const REVOKED_CLOSE_CODE = 1008

export interface DeviceRegistryOptions {
  /** `.vinta-ai-maestro`: where `devices.json` lives. */
  readonly stateRoot: string
  /** The project's directory name, as `GET /api/hello` and the TXT record say it. */
  readonly project: string
  readonly version: string
  readonly logger?: Logger
  /** Called with every code and token as it is minted. `redactValue` in `ui`. */
  readonly onSecret?: (value: string) => void
  readonly now?: () => number
  readonly hostname?: () => string
  readonly interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
}

interface Claim {
  readonly nonceDigest: Buffer
  readonly device: ClaimingDevice
  readonly words: readonly string[]
}

interface Window {
  readonly id: string
  readonly codeDigest: Buffer
  readonly expiresAt: number
  state: PairingStateName
  reason: PairingCloseReason | null
  claim: Claim | null
}

/** The outcome of an operator's confirm or refuse. */
export type PairingDecision =
  | { readonly ok: true; readonly state: PairingState }
  | { readonly ok: false; readonly reason: 'unknown' | 'closed' | 'not_claimed' }

/** The outcome of the phone's poll for its token. */
export type Collection =
  | { readonly kind: 'invalid' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'closed' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'collected'; readonly response: PairTokenResponse }

export class DeviceRegistry {
  readonly #path: string
  readonly #project: string
  readonly #version: string
  readonly #log: Logger
  readonly #onSecret: (value: string) => void
  readonly #now: () => number
  readonly #hostname: () => string
  readonly #interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>
  #devices: StoredDevice[]
  #window: Window | null = null
  #endpoint: { readonly host: string; readonly port: number } | null = null
  readonly #sockets = new Map<string, Set<ClosableSocket>>()
  readonly #rates = new Map<string, { start: number; count: number }>()

  constructor(options: DeviceRegistryOptions) {
    this.#path = join(options.stateRoot, DEVICES_FILE)
    this.#project = options.project
    this.#version = options.version
    this.#log = options.logger ?? nullLogger()
    this.#onSecret = options.onSecret ?? (() => {})
    this.#now = options.now ?? (() => Date.now())
    this.#hostname = options.hostname ?? osHostname
    this.#interfaces = options.interfaces ?? networkInterfaces
    this.#devices = this.#load()
  }

  /** Where the daemon listens, once it does. The pairing URI is built from it. */
  listening(host: string, port: number): void {
    this.#endpoint = { host, port }
  }

  hello(): HelloResponse {
    return { protocol: DEVICE_PROTOCOL, project: this.#project, version: this.#version }
  }

  // -------------------------------------------------------------------------
  // Rate limiting
  // -------------------------------------------------------------------------

  /**
   * A fixed window per route and remote address. `null` admits the request;
   * otherwise the seconds until the window resets, for `Retry-After`.
   */
  limit(bucket: RateBucket, address: string): number | null {
    const now = this.#now()
    const key = `${bucket}\0${address}`
    if (this.#rates.size > 4096) {
      for (const [other, entry] of this.#rates) {
        if (now - entry.start >= RATE_WINDOW_MS) this.#rates.delete(other)
      }
    }
    const entry = this.#rates.get(key)
    if (entry === undefined || now - entry.start >= RATE_WINDOW_MS) {
      this.#rates.set(key, { start: now, count: 1 })
      return null
    }
    entry.count += 1
    if (entry.count <= RATE_LIMITS[bucket]) return null
    this.#log.warn('devices.rate_limited', { bucket })
    return Math.max(1, Math.ceil((entry.start + RATE_WINDOW_MS - now) / 1000))
  }

  // -------------------------------------------------------------------------
  // Pairing (§25.2)
  // -------------------------------------------------------------------------

  /** Opens a window, closing any open one as `cancelled`. */
  openPairing(): PairingWindow {
    const previous = this.#current()
    if (previous !== null && previous.state !== 'closed') this.#close(previous, 'cancelled')

    const code = randomBytes(32).toString('base64url')
    this.#onSecret(code)
    const window: Window = {
      id: randomUUID(),
      codeDigest: sha256(code),
      expiresAt: this.#now() + PAIRING_TTL_MS,
      state: 'waiting',
      reason: null,
      claim: null,
    }
    this.#window = window
    const port = this.#endpoint?.port ?? 0
    const addresses = this.addresses()
    const params = new URLSearchParams([
      ['v', String(DEVICE_PROTOCOL)],
      ['code', code],
      ['project', this.#project],
      ['port', String(port)],
      ...addresses.map((address): [string, string] => ['addr', address]),
    ])
    this.#log.info('devices.pairing_opened', { pairing: window.id, addresses: addresses.length })
    return {
      id: window.id,
      code,
      uri: `${PAIRING_URI_SCHEME}://pair?${params.toString()}`,
      addresses,
      port,
      expiresAt: window.expiresAt,
    }
  }

  /** The open window's state, or `null` when none is open (closed, expired or never opened). */
  openPairingState(): PairingState | null {
    const window = this.#current()
    return window === null || window.state === 'closed' ? null : view(window)
  }

  /** The window's state for the page, or `null` for an id that is not the current window. */
  pairingState(id: string): PairingState | null {
    const window = this.#current()
    if (window === null || window.id !== id) return null
    return view(window)
  }

  /**
   * The phone's claim. `null` is the uniform refusal: no window, a wrong code,
   * an expired, claimed, closed or replaced one all look the same from outside.
   */
  claim(request: PairClaimRequest): PairClaimResponse | null {
    const window = this.#current()
    const matches = digestMatches(window?.codeDigest ?? null, request.code)
    if (window === null || !matches || window.state !== 'waiting') return null

    const hash = sha256(`${request.code}:${request.nonce}`)
    const words = bytewords(hash.subarray(0, PAIRING_WORD_COUNT))
    window.state = 'claimed'
    window.claim = {
      nonceDigest: sha256(request.nonce),
      device: {
        name: request.device.name,
        platform: request.device.platform,
        model: request.device.model ?? null,
      },
      words,
    }
    this.#log.info('devices.pairing_claimed', { pairing: window.id, platform: request.device.platform })
    return { pairing: window.id, words }
  }

  /** The operator's confirmation: the words on the page matched the phone in hand. */
  confirm(id: string): PairingDecision {
    const window = this.#current()
    if (window === null || window.id !== id) return { ok: false, reason: 'unknown' }
    if (window.state === 'closed') return { ok: false, reason: 'closed' }
    if (window.state === 'waiting') return { ok: false, reason: 'not_claimed' }
    if (window.state === 'claimed') {
      window.state = 'confirmed'
      this.#log.info('devices.pairing_confirmed', { pairing: window.id })
    }
    return { ok: true, state: view(window) }
  }

  /** The operator's refusal, or closing a window nobody claimed. Idempotent. */
  refuse(id: string): PairingDecision {
    const window = this.#current()
    if (window === null || window.id !== id) return { ok: false, reason: 'unknown' }
    if (window.state !== 'closed') this.#close(window, window.state === 'waiting' ? 'cancelled' : 'refused')
    return { ok: true, state: view(window) }
  }

  /** The phone's poll: pending, the token once, or closed. */
  collect(request: PairTokenRequest): Collection {
    const window = this.#current()
    const codeMatches = digestMatches(window?.codeDigest ?? null, request.code)
    const nonceMatches = digestMatches(window?.claim?.nonceDigest ?? null, request.nonce)
    if (window === null || window.claim === null || !codeMatches || !nonceMatches) return { kind: 'invalid' }
    if (window.state === 'closed') return { kind: 'closed' }
    if (window.state === 'claimed') return { kind: 'pending' }

    const token = `${DEVICE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    this.#onSecret(token)
    const now = this.#now()
    const record: StoredDevice = {
      id: randomUUID(),
      name: window.claim.device.name,
      platform: window.claim.device.platform,
      ...(window.claim.device.model === null ? {} : { model: window.claim.device.model }),
      digest: sha256(token).toString('hex'),
      pairedAt: now,
      lastSeenAt: now,
    }
    const next = [...this.#devices, record]
    try {
      this.#write(next)
    } catch (error) {
      // Not handed over: a token whose record did not reach the disk would stop
      // working at the next restart, with nothing on the page to say why.
      this.#log.error('devices.write_failed', { pairing: window.id, ...errorFields(error) })
      return { kind: 'failed' }
    }
    this.#devices = next
    this.#close(window, 'paired')
    this.#log.info('devices.paired', { pairing: window.id, device: record.id, platform: record.platform })
    return { kind: 'collected', response: { token, device: toPublic(record) } }
  }

  // -------------------------------------------------------------------------
  // Devices (§25.3)
  // -------------------------------------------------------------------------

  /**
   * The device a token belongs to, or `null` — for a token that is not a
   * device's, and for a revoked device's. Marks the device seen.
   */
  authenticate(presented: string | null): DeviceRecord | null {
    if (presented === null || !presented.startsWith(DEVICE_TOKEN_PREFIX)) return null
    const digest = sha256(presented)
    let found: StoredDevice | null = null
    for (const device of this.#devices) {
      // Every record compared, none skipped, whichever matched.
      if (timingSafeEqual(Buffer.from(device.digest, 'hex'), digest) && found === null) found = device
    }
    if (found === null || found.revokedAt !== undefined) return null
    this.#seen(found)
    return toPublic(found)
  }

  list(): DeviceRecord[] {
    return [...this.#devices].reverse().map(toPublic)
  }

  self(device: DeviceRecord): DeviceSelf {
    return {
      id: device.id,
      name: device.name,
      project: this.#project,
      version: this.#version,
      protocol: DEVICE_PROTOCOL,
    }
  }

  /**
   * Marks the device revoked, keeps its record, and closes its sockets. Its
   * next request is a `401`. `null` for an id with no record.
   */
  revoke(id: string): DeviceRecord | null {
    const index = this.#devices.findIndex((device) => device.id === id)
    const device = this.#devices[index]
    if (device === undefined) return null
    if (device.revokedAt === undefined) {
      const next = [...this.#devices]
      const revoked: StoredDevice = { ...device, revokedAt: this.#now() }
      next[index] = revoked
      // In memory first, whatever the disk says: a revocation that waited on a
      // write would leave the token working on a full disk.
      this.#devices = next
      try {
        this.#write(next)
      } catch (error) {
        this.#log.error('devices.write_failed', { device: id, ...errorFields(error) })
      }
      this.#log.info('devices.revoked', { device: id })
    }
    for (const socket of this.#sockets.get(id) ?? []) socket.close(REVOKED_CLOSE_CODE, 'revoked')
    this.#sockets.delete(id)
    return toPublic(this.#devices[index] as StoredDevice)
  }

  /** Remembers a device's open socket, for `revoke`. The returned function forgets it. */
  trackSocket(id: string, socket: ClosableSocket): () => void {
    let set = this.#sockets.get(id)
    if (set === undefined) {
      set = new Set()
      this.#sockets.set(id, set)
    }
    set.add(socket)
    return () => {
      const current = this.#sockets.get(id)
      current?.delete(socket)
      if (current?.size === 0) this.#sockets.delete(id)
    }
  }

  /**
   * The addresses a phone might reach this `ui` on, for the URI's `addr`s.
   *
   * A wildcard bind cannot know which interface the phone shares, so it lists
   * every non-internal one — IPv4 for `0.0.0.0`, which listens on nothing
   * else, and IPv6 too for `::` — then the host's `.local` name. IPv6
   * link-local addresses are left out: they need an interface scope a URI
   * cannot carry usefully. A named bind is its own one address.
   */
  addresses(): string[] {
    const host = this.#endpoint?.host ?? '127.0.0.1'
    if (host !== '0.0.0.0' && host !== '::') return [host]
    const out: string[] = []
    const infos = Object.values(this.#interfaces()).flatMap((list) => list ?? [])
    for (const info of infos) {
      if (info.internal || info.family !== 'IPv4') continue
      if (!out.includes(info.address)) out.push(info.address)
    }
    if (host === '::') {
      for (const info of infos) {
        if (info.internal || info.family !== 'IPv6' || /^fe80:/i.test(info.address)) continue
        if (!out.includes(info.address)) out.push(info.address)
      }
    }
    const name = this.#hostname().replace(/\.local\.?$/i, '')
    if (name !== '') out.push(`${name}.local`)
    return out
  }

  // -------------------------------------------------------------------------

  /** The window, with its expiry applied. */
  #current(): Window | null {
    const window = this.#window
    if (window !== null && window.state !== 'closed' && this.#now() >= window.expiresAt) {
      this.#close(window, 'expired')
    }
    return window
  }

  #close(window: Window, reason: PairingCloseReason): void {
    window.state = 'closed'
    window.reason = reason
    if (reason !== 'paired') this.#log.info('devices.pairing_closed', { pairing: window.id, reason })
  }

  #seen(found: StoredDevice): void {
    const now = this.#now()
    if (now - found.lastSeenAt < LAST_SEEN_RESOLUTION_MS) return
    const next = this.#devices.map((device) => (device === found ? { ...device, lastSeenAt: now } : device))
    this.#devices = next
    try {
      this.#write(next)
    } catch (error) {
      this.#log.warn('devices.write_failed', { device: found.id, ...errorFields(error) })
    }
  }

  #load(): StoredDevice[] {
    let text: string
    try {
      text = readFileSync(this.#path, 'utf8')
    } catch {
      return []
    }
    try {
      const parsed = DevicesFileSchema.safeParse(JSON.parse(text))
      if (parsed.success) return parsed.data.devices
    } catch {
      // Falls through to the warning below.
    }
    // No device is admitted on a file that cannot be read. Pairing again
    // rewrites it.
    this.#log.warn('devices.unreadable')
    return []
  }

  #write(devices: readonly StoredDevice[]): void {
    mkdirSync(dirname(this.#path), { recursive: true })
    const temporary = `${this.#path}.${process.pid}.tmp`
    writeFileSync(temporary, `${JSON.stringify({ devices }, null, 2)}\n`, { mode: 0o600 })
    // `mode` applies only when the file is created; a leftover temporary keeps
    // whatever it had.
    chmodSync(temporary, 0o600)
    renameSync(temporary, this.#path)
  }
}

/**
 * Everything a device token may reach is everything the operator's may,
 * except what this refuses (§25.3). Matched against the path Hono routes on
 * (`routePathOf`), case-insensitively, so no spelling of a refused path is a
 * way round it.
 */
const DEVICE_DENIED: readonly { readonly method: string | null; readonly path: RegExp }[] = [
  // Pairing another device or revoking one. `GET /api/devices/self` is let through below.
  { method: null, path: /^\/api\/devices(?:\/.*)?$/i },
  { method: null, path: /^\/api\/runs\/[^/]+\/exec(?:\/.*)?$/i },
  { method: null, path: /^\/api\/runs\/[^/]+\/amend\/?$/i },
  { method: 'PUT', path: /^\/api\/workflows\/[^/]+\/?$/i },
  { method: 'PUT', path: /^\/api\/settings\/?$/i },
  // The agents' routes: leases, gates, and the judge and guard hooks.
  { method: null, path: /^\/api\/runs\/[^/]+\/leases(?:\/.*)?$/i },
  { method: 'POST', path: /^\/api\/runs\/[^/]+\/gates\/?$/i },
  { method: null, path: /^\/api\/runs\/[^/]+\/(?:permission|guard)\/?$/i },
  // A one-time page link redeems to the operator token, so asking for one is asking for that token.
  { method: null, path: /^\/api\/open-link\/?$/i },
  // Installing the bootstrap skills writes the project's configuration, like PUT /api/settings.
  { method: 'POST', path: /^\/api\/authoring\/setup\/install\/?$/i },
]

export const DEVICE_SELF_PATH = '/api/devices/self'

export function deviceMayReach(method: string, path: string): boolean {
  const upper = method.toUpperCase()
  if (upper === 'GET' && path === DEVICE_SELF_PATH) return true
  return !DEVICE_DENIED.some((rule) => (rule.method === null || rule.method === upper) && rule.path.test(path))
}

/**
 * The path Hono will route `url` on — decoded as its router decodes it — so a
 * rule checked here in `ui` is checked on the same string the job's router
 * will match, whatever percent-encoding the request arrived in.
 */
export function routePathOf(url: URL): string {
  return getPath({ url: url.href } as Request)
}

function view(window: Window): PairingState {
  return {
    id: window.id,
    state: window.state,
    device: window.claim?.device ?? null,
    words: window.claim === null ? null : [...window.claim.words],
    expiresAt: window.expiresAt,
    reason: window.reason,
  }
}

function toPublic(device: StoredDevice): DeviceRecord {
  return {
    id: device.id,
    name: device.name,
    platform: device.platform,
    model: device.model ?? null,
    pairedAt: device.pairedAt,
    lastSeenAt: device.lastSeenAt,
    revokedAt: device.revokedAt ?? null,
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/**
 * Constant-time over fixed-length digests. With nothing to compare against,
 * a digest is still computed and compared, so "no window" costs what "wrong
 * code" does.
 */
function digestMatches(expected: Buffer | null, presented: string): boolean {
  const against = expected ?? NO_DIGEST
  return timingSafeEqual(against, sha256(presented)) && expected !== null
}

const NO_DIGEST = Buffer.alloc(32)
