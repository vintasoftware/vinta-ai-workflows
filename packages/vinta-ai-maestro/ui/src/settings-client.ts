/**
 * The Settings view's half of the wire (§18.6): `.vinta-ai-workflows.yaml`.
 *
 * Its own client for the reason `plans-client.ts` is: the file is neither a
 * run nor a plan. Same rules as its neighbours — the daemon's zod schemas are
 * the contract in both directions, the token rides in a header, and a refusal
 * carries a code (and, for an invalid save, the paths and rules that refused
 * it), never the text that was refused.
 */
import type { z } from 'zod'
import {
  ErrorResponseSchema,
  SettingsCheckResponseSchema,
  SettingsResponseSchema,
  SettingsSaveResponseSchema,
  type Issue,
  type SettingsChangeRequest,
  type SettingsCheckResponse,
  type SettingsResponse,
  type SettingsSaveResponse,
} from '../../src/daemon/schemas.ts'

const TOKEN_QUERY = 'token'

/** A refusal the daemon explained: `stale`, `not_bootstrapped`, `invalid_settings`… */
export class SettingsRefused extends Error {
  readonly code: string
  readonly issues: readonly Issue[]
  constructor(code: string, issues: readonly Issue[] = []) {
    super(`settings request refused: ${code}`)
    this.name = 'SettingsRefused'
    this.code = code
    this.issues = issues
  }
}

export interface SettingsClient {
  readonly read: () => Promise<SettingsResponse>
  readonly check: (change: SettingsChangeRequest) => Promise<SettingsCheckResponse>
  readonly save: (change: SettingsChangeRequest) => Promise<SettingsSaveResponse>
}

export function createSettingsClient(origin: string, token: string): SettingsClient {
  return {
    read: () => call('GET', '/api/settings', SettingsResponseSchema),
    check: (change) => call('POST', '/api/settings/check', SettingsCheckResponseSchema, change),
    save: (change) => call('PUT', '/api/settings', SettingsSaveResponseSchema, change),
  }

  async function call<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!response.ok) throw await refusal(response)
    const parsed = schema.safeParse(await response.json())
    if (!parsed.success) throw new Error(`${path}: response did not match the daemon schema`)
    return parsed.data
  }
}

/** The page's own origin and the token the daemon put in the URL (§10). */
export function pageSettingsClient(): SettingsClient {
  return createSettingsClient(location.origin, new URLSearchParams(location.search).get(TOKEN_QUERY) ?? '')
}

async function refusal(response: Response): Promise<SettingsRefused> {
  try {
    const parsed = ErrorResponseSchema.safeParse(await response.json())
    return parsed.success
      ? new SettingsRefused(parsed.data.error, parsed.data.issues ?? [])
      : new SettingsRefused(`http_${response.status}`)
  } catch {
    return new SettingsRefused(`http_${response.status}`)
  }
}
