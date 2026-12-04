/**
 * Settings → Devices' half of the wire (§25): pairing windows and the paired
 * devices, the operator's alone.
 *
 * Its own client for the reason `settings-client.ts` is. The contract is the
 * daemon's `device-wire.ts`, parsed in both directions' sense: every response
 * goes through its schema. A refusal carries its code and nothing else.
 *
 * The pairing code reaches the page once, in the window `openPairing`
 * returns, because the QR is drawn from it. It is never logged, and the
 * dialog that holds it forgets it when it closes.
 */
import type { z } from 'zod'
import {
  DeviceListResponseSchema,
  DeviceRevokeResponseSchema,
  OpenPairingResponseSchema,
  PairingStateSchema,
  PairingWindowSchema,
  type DeviceListResponse,
  type DeviceRevokeResponse,
  type OpenPairingResponse,
  type PairingState,
  type PairingWindow,
} from '../../src/daemon/device-wire.ts'
import { ErrorResponseSchema } from '../../src/daemon/schemas.ts'

const TOKEN_QUERY = 'token'

/** A refusal the daemon explained: `unknown_pairing`, `pairing_closed`, `pairing_not_claimed`… */
export class DevicesRefused extends Error {
  readonly code: string
  constructor(code: string) {
    super(`devices request refused: ${code}`)
    this.name = 'DevicesRefused'
    this.code = code
  }
}

export interface DevicesClient {
  readonly list: () => Promise<DeviceListResponse>
  readonly openPairing: () => Promise<PairingWindow>
  readonly pairing: (id: string) => Promise<PairingState>
  /** The window open now, whoever opened it. */
  readonly openWindow: () => Promise<OpenPairingResponse>
  readonly confirm: (id: string) => Promise<PairingState>
  readonly refuse: (id: string) => Promise<PairingState>
  readonly revoke: (id: string) => Promise<DeviceRevokeResponse>
}

export function createDevicesClient(origin: string, token: string): DevicesClient {
  const pairingPath = (id: string): string => `/api/devices/pairings/${encodeURIComponent(id)}`
  return {
    list: () => call('GET', '/api/devices', DeviceListResponseSchema),
    openPairing: () => call('POST', '/api/devices/pairings', PairingWindowSchema),
    pairing: (id) => call('GET', pairingPath(id), PairingStateSchema),
    openWindow: () => call('GET', '/api/devices/pairings', OpenPairingResponseSchema),
    confirm: (id) => call('POST', `${pairingPath(id)}/confirm`, PairingStateSchema),
    refuse: (id) => call('DELETE', pairingPath(id), PairingStateSchema),
    revoke: (id) => call('DELETE', `/api/devices/${encodeURIComponent(id)}`, DeviceRevokeResponseSchema),
  }

  async function call<T>(method: string, path: string, schema: z.ZodType<T>): Promise<T> {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw await refusal(response)
    const parsed = schema.safeParse(await response.json())
    if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
    return parsed.data
  }
}

/** The page's own origin and the token the daemon put in the URL (§10). */
export function pageDevicesClient(): DevicesClient {
  return createDevicesClient(location.origin, new URLSearchParams(location.search).get(TOKEN_QUERY) ?? '')
}

async function refusal(response: Response): Promise<DevicesRefused> {
  try {
    const parsed = ErrorResponseSchema.safeParse(await response.json())
    return new DevicesRefused(parsed.success ? parsed.data.error : `http_${response.status}`)
  } catch {
    return new DevicesRefused(`http_${response.status}`)
  }
}
