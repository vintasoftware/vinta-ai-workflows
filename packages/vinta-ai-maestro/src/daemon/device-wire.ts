/**
 * §25's wire: discovery, pairing and the device token, as zod schemas and the
 * types inferred from them.
 *
 * **Imports nothing but `zod`, on purpose.** The companion app
 * (`packages/vinta-maestro-app`) imports this module type-only, through a
 * relative path, to compile against the same contract the daemon answers
 * with. Anything Node-only here would reach a React Native bundle the first
 * time someone turned one of those imports into a value import.
 *
 * The conventions are `schemas.ts`'s: request bodies are strict objects, so a
 * typo is a `400`; response fields that may be absent are **nullable, never
 * optional**; times are epoch milliseconds. No response here carries a token's
 * digest, and only `PairTokenResponse` carries a token — once.
 */
import { z } from 'zod'

/** §25.1: the device protocol's version, in the TXT record and `GET /api/hello`. */
export const DEVICE_PROTOCOL = 1

/** The mDNS service type `ui --announce` publishes (§25.1). */
export const DEVICE_SERVICE_TYPE = 'vinta-maestro'

/** The scheme of the pairing URI the QR carries (§25.2). */
export const PAIRING_URI_SCHEME = 'vinta-maestro'

/** How long a pairing window stays open (§25.2). */
export const PAIRING_TTL_MS = 5 * 60_000

/** How many words the operator compares with the phone in hand (§25.2). */
export const PAIRING_WORD_COUNT = 4

/** The device token's prefix (§25.3): what tells it apart from the operator's at a glance. */
export const DEVICE_TOKEN_PREFIX = 'vmd_'

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/** `GET /api/hello`: the TXT record's facts, for an address typed by hand. */
export const HelloResponseSchema = z.strictObject({
  protocol: z.literal(DEVICE_PROTOCOL),
  /** The project's directory name. */
  project: z.string(),
  /** maestro's version. */
  version: z.string(),
})

// ---------------------------------------------------------------------------
// Pairing: the operator's half
// ---------------------------------------------------------------------------

/** What the phone says about itself when it claims a window. */
export const DeviceInfoSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  /** `ios`, `android`, … — free text, shown on the page. */
  platform: z.string().trim().min(1).max(40),
  model: z.string().trim().min(1).max(100).optional(),
})

/** The same facts as a response field: `model` is null rather than absent. */
export const ClaimingDeviceSchema = z.strictObject({
  name: z.string(),
  platform: z.string(),
  model: z.string().nullable(),
})

/**
 * `POST /api/devices/pairings`: a new window. Answered to the operator only,
 * and the one response besides `PairTokenResponse` that carries a secret: the
 * code, which is what the QR shows.
 */
export const PairingWindowSchema = z.strictObject({
  id: z.string(),
  /** 256 bits, base64url. One claim, five minutes. */
  code: z.string(),
  /**
   * `vinta-maestro://pair?v=1&code=…&project=…&port=…&addr=…&addr=…`, one
   * `addr` per address the phone might reach this `ui` on.
   */
  uri: z.string(),
  /** The `addr` values, in the URI's order. All loopback means a phone cannot reach it. */
  addresses: z.array(z.string()),
  port: z.number().int(),
  expiresAt: z.number().int(),
})

export const PAIRING_STATES = ['waiting', 'claimed', 'confirmed', 'closed'] as const

/** Why a window closed: the token was collected, the operator refused, it ran out, or another replaced it. */
export const PAIRING_CLOSE_REASONS = ['paired', 'refused', 'expired', 'cancelled'] as const

/** `GET /api/devices/pairings/:id`, polled by the page; also the answer to confirm and refuse. */
export const PairingStateSchema = z.strictObject({
  id: z.string(),
  state: z.enum(PAIRING_STATES),
  /** The claiming device, once there is one. */
  device: ClaimingDeviceSchema.nullable(),
  /** The four words, once claimed: compare them with the phone in hand. */
  words: z.array(z.string()).nullable(),
  expiresAt: z.number().int(),
  /** Set once `state` is `closed`. */
  reason: z.enum(PAIRING_CLOSE_REASONS).nullable(),
})

/**
 * `GET /api/devices/pairings`, operator only: the window open right now, or
 * `null`. How the page finds a window it did not open itself — `ui --pair`'s,
 * or another tab's — so the operator can confirm a phone that claimed it.
 * Never the code: only its digest is kept.
 */
export const OpenPairingResponseSchema = z.strictObject({
  pairing: PairingStateSchema.nullable(),
})

// ---------------------------------------------------------------------------
// Pairing: the phone's half (no token — the code is the secret)
// ---------------------------------------------------------------------------

/** The phone's own randomness, so the words depend on the phone as well as the code. */
const NonceSchema = z.string().min(8).max(512)
const CodeSchema = z.string().min(1).max(512)

/** `POST /api/pair`. */
export const PairClaimRequestSchema = z.strictObject({
  code: CodeSchema,
  nonce: NonceSchema,
  device: DeviceInfoSchema,
})

/** `202` to `POST /api/pair`. */
export const PairClaimResponseSchema = z.strictObject({
  /** The window's id: the same one the page polls. */
  pairing: z.string(),
  words: z.array(z.string()).length(PAIRING_WORD_COUNT),
})

/** `POST /api/pair/token`: the same code and nonce the claim was made with. */
export const PairTokenRequestSchema = z.strictObject({
  code: CodeSchema,
  nonce: NonceSchema,
})

/** `202` to `POST /api/pair/token`: the operator has not decided yet. Poll again. */
export const PairTokenPendingSchema = z.strictObject({
  state: z.literal('pending'),
})

// ---------------------------------------------------------------------------
// The device
// ---------------------------------------------------------------------------

/** A paired device as the page and the app see it. Never its digest. */
export const DeviceRecordSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  model: z.string().nullable(),
  pairedAt: z.number().int(),
  /** Updated at most once a minute, so it is accurate to a minute. */
  lastSeenAt: z.number().int(),
  revokedAt: z.number().int().nullable(),
})

/** `200` to `POST /api/pair/token`, exactly once per window. */
export const PairTokenResponseSchema = z.strictObject({
  /** `vmd_` + 256 bits, base64url. Kept by the app; never shown again. */
  token: z.string(),
  device: DeviceRecordSchema,
})

/** `GET /api/devices`, operator only. */
export const DeviceListResponseSchema = z.strictObject({
  devices: z.array(DeviceRecordSchema),
})

/** `DELETE /api/devices/:id`, operator only: the record, now revoked. */
export const DeviceRevokeResponseSchema = z.strictObject({
  device: DeviceRecordSchema,
})

/** `GET /api/devices/self`, the device token only: does my token still work, and where am I. */
export const DeviceSelfSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  project: z.string(),
  version: z.string(),
  protocol: z.literal(DEVICE_PROTOCOL),
})

/**
 * The refusal codes §25 adds, in the API's usual `{ error, issues }` body:
 * `pairing_invalid` (401, wrong/expired/used/cancelled code, or a second
 * claim), `pairing_closed` (410), `rate_limited` (429), `device_forbidden`
 * (403), `unknown_pairing` and `unknown_device` (404), `pairing_not_claimed`
 * (409).
 */
export const DEVICE_ERRORS = [
  'pairing_invalid',
  'pairing_closed',
  'rate_limited',
  'device_forbidden',
  'unknown_pairing',
  'unknown_device',
  'pairing_not_claimed',
] as const

export type HelloResponse = z.infer<typeof HelloResponseSchema>
export type DeviceInfo = z.infer<typeof DeviceInfoSchema>
export type ClaimingDevice = z.infer<typeof ClaimingDeviceSchema>
export type PairingWindow = z.infer<typeof PairingWindowSchema>
export type PairingStateName = (typeof PAIRING_STATES)[number]
export type PairingCloseReason = (typeof PAIRING_CLOSE_REASONS)[number]
export type PairingState = z.infer<typeof PairingStateSchema>
export type OpenPairingResponse = z.infer<typeof OpenPairingResponseSchema>
export type PairClaimRequest = z.infer<typeof PairClaimRequestSchema>
export type PairClaimResponse = z.infer<typeof PairClaimResponseSchema>
export type PairTokenRequest = z.infer<typeof PairTokenRequestSchema>
export type PairTokenPending = z.infer<typeof PairTokenPendingSchema>
export type PairTokenResponse = z.infer<typeof PairTokenResponseSchema>
export type DeviceRecord = z.infer<typeof DeviceRecordSchema>
export type DeviceListResponse = z.infer<typeof DeviceListResponseSchema>
export type DeviceRevokeResponse = z.infer<typeof DeviceRevokeResponseSchema>
export type DeviceSelf = z.infer<typeof DeviceSelfSchema>
export type DeviceError = (typeof DEVICE_ERRORS)[number]
