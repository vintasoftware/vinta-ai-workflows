/**
 * §25's routes, in two halves registered at two different points of
 * `createApi`.
 *
 * **Before the token check:** `GET /api/hello`, `POST /api/pair` and
 * `POST /api/pair/token`. They answer without a token because the phone has
 * none yet; the pairing code is the secret on the two that need one. Each is
 * rate limited per remote address — the remote address of the TCP socket,
 * never a header a client could write.
 *
 * **After it:** the operator's pairing windows and device list, and the
 * device's own `GET /api/devices/self`. `deviceMayReach` has already refused
 * a device everything else under `/api/devices` by the time these run.
 *
 * Bodies and codes never reach a log or an error body: a refusal is a code,
 * and the request middleware in `api.ts` logs only the path.
 */
import type { IncomingMessage } from 'node:http'
import type { Context, Hono } from 'hono'
import {
  PairClaimRequestSchema,
  PairTokenRequestSchema,
  type DeviceListResponse,
  type DeviceRecord,
  type DeviceRevokeResponse,
  type OpenPairingResponse,
  type PairTokenPending,
} from './device-wire.ts'
import { DEVICE_SELF_PATH, type DeviceRegistry, type PairingDecision, type RateBucket } from './devices.ts'
import { readJson } from './plans.ts'

type Status = 400 | 401 | 403 | 404 | 409 | 410 | 429 | 500

function refuse(c: Context, status: Status, error: string, headers?: Record<string, string>): Response {
  return c.json({ error, issues: null }, status, headers)
}

/** The socket's own address, as `bridge.ts` hands the request over. */
function remoteAddressOf(c: Context): string {
  const env = c.env as { readonly incoming?: IncomingMessage } | undefined
  return env?.incoming?.socket.remoteAddress ?? 'unknown'
}

function limited(c: Context, devices: DeviceRegistry, bucket: RateBucket): Response | null {
  const retryAfter = devices.limit(bucket, remoteAddressOf(c))
  return retryAfter === null ? null : refuse(c, 429, 'rate_limited', { 'retry-after': String(retryAfter) })
}

/** The three routes a phone reaches without a token. Register before the token check. */
export function registerPairingRoutes(app: Hono, devices: DeviceRegistry): void {
  app.get('/api/hello', (c) => limited(c, devices, 'hello') ?? c.json(devices.hello()))

  app.post('/api/pair', async (c) => {
    const refused = limited(c, devices, 'pair')
    if (refused !== null) return refused
    const body = await readJson(c, PairClaimRequestSchema)
    if ('issues' in body) return c.json({ error: 'invalid_request', issues: body.issues }, 400)
    const claimed = devices.claim(body.value)
    if (claimed === null) return refuse(c, 401, 'pairing_invalid')
    return c.json(claimed, 202)
  })

  app.post('/api/pair/token', async (c) => {
    const refused = limited(c, devices, 'token')
    if (refused !== null) return refused
    const body = await readJson(c, PairTokenRequestSchema)
    if ('issues' in body) return c.json({ error: 'invalid_request', issues: body.issues }, 400)
    const collected = devices.collect(body.value)
    switch (collected.kind) {
      case 'invalid':
        return refuse(c, 401, 'pairing_invalid')
      case 'pending':
        return c.json({ state: 'pending' } satisfies PairTokenPending, 202)
      case 'closed':
        return refuse(c, 410, 'pairing_closed')
      case 'failed':
        return refuse(c, 500, 'write_failed')
      case 'collected':
        return c.json(collected.response)
    }
  })
}

export interface DeviceRoutesOptions {
  readonly devices: DeviceRegistry
  /** Whether the request carries the operator's own token — not the coordinator's, an agent's or a device's. */
  readonly isOperator: (c: Context) => boolean
  /** The device a request's token belongs to, or `null`. */
  readonly deviceOf: (c: Context) => DeviceRecord | null
}

/** The operator's pairing and device routes, and the device's own. Register after the token check. */
export function registerDeviceRoutes(app: Hono, options: DeviceRoutesOptions): void {
  const { devices } = options

  app.get(DEVICE_SELF_PATH, (c) => {
    const device = options.deviceOf(c)
    if (device === null) return refuse(c, 404, 'unknown_device')
    return c.json(devices.self(device))
  })

  const operatorOnly = async (c: Context, next: () => Promise<void>): Promise<Response | void> => {
    if (c.req.method === 'GET' && c.req.path === DEVICE_SELF_PATH) return await next()
    if (!options.isOperator(c)) return refuse(c, 403, 'operator_only')
    await next()
  }
  app.use('/api/devices', operatorOnly)
  app.use('/api/devices/*', operatorOnly)

  app.post('/api/devices/pairings', (c) => c.json(devices.openPairing(), 201))

  app.get('/api/devices/pairings', (c) => c.json({ pairing: devices.openPairingState() } satisfies OpenPairingResponse))

  app.get('/api/devices/pairings/:id', (c) => {
    const state = devices.pairingState(c.req.param('id'))
    return state === null ? refuse(c, 404, 'unknown_pairing') : c.json(state)
  })

  app.post('/api/devices/pairings/:id/confirm', (c) => decided(c, devices.confirm(c.req.param('id'))))
  app.delete('/api/devices/pairings/:id', (c) => decided(c, devices.refuse(c.req.param('id'))))

  app.get('/api/devices', (c) => c.json({ devices: devices.list() } satisfies DeviceListResponse))

  app.delete('/api/devices/:id', (c) => {
    const revoked = devices.revoke(c.req.param('id'))
    if (revoked === null) return refuse(c, 404, 'unknown_device')
    return c.json({ device: revoked } satisfies DeviceRevokeResponse)
  })
}

function decided(c: Context, decision: PairingDecision): Response {
  if (decision.ok) return c.json(decision.state)
  switch (decision.reason) {
    case 'unknown':
      return refuse(c, 404, 'unknown_pairing')
    case 'closed':
      return refuse(c, 410, 'pairing_closed')
    case 'not_claimed':
      return refuse(c, 409, 'pairing_not_claimed')
  }
}
