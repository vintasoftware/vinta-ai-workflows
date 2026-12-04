/**
 * The phone's half of pairing (SPEC §25.2): read the pairing URI, find an address that answers,
 * claim the window, and collect the token once the operator confirms on the computer.
 *
 * The code in the URI is a secret for five minutes: it is never logged, stored or shown. The nonce
 * is this phone's own randomness, so the four words depend on the phone as well as the code.
 */
import * as Crypto from 'expo-crypto'
import * as Device from 'expo-device'
import { Platform } from 'react-native'

import {
  PAIRING_URI_SCHEME,
  PairClaimResponseSchema,
  PairTokenPendingSchema,
  PairTokenResponseSchema,
  type DeviceInfo,
  type DeviceRecord,
} from '../../../vinta-ai-maestro/src/daemon/device-wire.ts'
import { DEVICE_PROTOCOL, hello, originOf, type Hello } from '../api/hello'

export interface PairingTicket {
  readonly code: string
  readonly project: string | null
  readonly port: number
  /** Hosts to try, in the URI's order. */
  readonly addresses: readonly string[]
}

/** `vinta-maestro://pair?v=1&code=…&project=…&port=…&addr=…`, or null when it isn't one. */
export function parsePairingUri(text: string): PairingTicket | null {
  // Parsed by hand: React Native's URL polyfill doesn't implement every accessor on every version.
  const match = new RegExp(`^${PAIRING_URI_SCHEME}://pair/?\\?(.*)$`).exec(text.trim())
  if (match === null) return null
  const params: Record<string, string | string[]> = {}
  for (const pair of (match[1] ?? '').split('&')) {
    if (pair === '') continue
    const at = pair.indexOf('=')
    let key: string
    let value: string
    try {
      key = decodeURIComponent(at === -1 ? pair : pair.slice(0, at))
      value = at === -1 ? '' : decodeURIComponent(pair.slice(at + 1).replace(/\+/g, ' '))
    } catch {
      return null
    }
    const existing = params[key]
    params[key] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value]
  }
  return ticketFromParams(params)
}

/** The same ticket from expo-router's params, when the OS opened the app with the URI. */
export function ticketFromParams(params: Record<string, string | string[] | undefined>): PairingTicket | null {
  const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v)
  const v = one(params.v)
  const code = one(params.code)
  const port = Number(one(params.port))
  // expo-router hands an array param back joined with commas, and no address contains one.
  const addr = (params.addr === undefined ? [] : Array.isArray(params.addr) ? params.addr : [params.addr]).flatMap((a) => a.split(','))
  if (v !== undefined && v !== String(DEVICE_PROTOCOL)) return null
  if (code === undefined || code.length === 0 || !Number.isInteger(port) || port <= 0 || port > 65535) return null
  const addresses = addr.map((a) => a.trim()).filter((a) => a.length > 0)
  if (addresses.length === 0) return null
  return { code, project: one(params.project) ?? null, port, addresses }
}

export interface Reached {
  readonly origin: string
  readonly host: string
  readonly hello: Hello
  /** The ticket's addresses with the one that answered first. */
  readonly addresses: readonly string[]
}

/** Tries every address at once; the first maestro `ui` that answers wins. */
export async function reach(addresses: readonly string[], port: number): Promise<Reached | null> {
  const attempts = addresses.map(async (host) => {
    const origin = originOf(host, port)
    const answer = await hello(origin)
    if (answer === null) throw new Error('no answer')
    return { origin, host, hello: answer }
  })
  try {
    const first = await Promise.any(attempts)
    return { ...first, addresses: [first.host, ...addresses.filter((a) => a !== first.host)] }
  } catch {
    return null
  }
}

export function newNonce(): string {
  const bytes = Crypto.getRandomBytes(32)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function thisDevice(): DeviceInfo {
  const name = (Device.deviceName ?? Device.modelName ?? (Platform.OS === 'ios' ? 'iPhone' : 'Android phone')).slice(0, 100)
  const model = Device.modelName ?? undefined
  return { name, platform: Platform.OS, ...(model === undefined ? {} : { model: model.slice(0, 100) }) }
}

export type ClaimOutcome =
  | { readonly kind: 'claimed'; readonly words: readonly string[] }
  /** Wrong, expired, used or cancelled: the daemon doesn't say which (SPEC §25.2). */
  | { readonly kind: 'invalid' }
  | { readonly kind: 'rate_limited' }
  | { readonly kind: 'unreachable' }

export async function claim(origin: string, code: string, nonce: string): Promise<ClaimOutcome> {
  let response: Response
  try {
    response = await fetch(`${origin}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, nonce, device: thisDevice() }),
    })
  } catch {
    return { kind: 'unreachable' }
  }
  if (response.status === 429) return { kind: 'rate_limited' }
  if (response.status !== 202) return { kind: 'invalid' }
  const parsed = PairClaimResponseSchema.safeParse(await response.json().catch(() => null))
  return parsed.success ? { kind: 'claimed', words: parsed.data.words } : { kind: 'invalid' }
}

export type TokenOutcome =
  | { readonly kind: 'pending' }
  | { readonly kind: 'paired'; readonly token: string; readonly device: DeviceRecord }
  /** Refused on the computer, expired, or replaced by another window. */
  | { readonly kind: 'closed' }
  | { readonly kind: 'unreachable' }

export async function collect(origin: string, code: string, nonce: string): Promise<TokenOutcome> {
  let response: Response
  try {
    response = await fetch(`${origin}/api/pair/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, nonce }),
    })
  } catch {
    return { kind: 'unreachable' }
  }
  const body: unknown = await response.json().catch(() => null)
  if (response.status === 202 && PairTokenPendingSchema.safeParse(body).success) return { kind: 'pending' }
  if (response.status === 200) {
    const parsed = PairTokenResponseSchema.safeParse(body)
    if (parsed.success) return { kind: 'paired', token: parsed.data.token, device: parsed.data.device }
  }
  if (response.status >= 500) return { kind: 'unreachable' }
  return { kind: 'closed' }
}
