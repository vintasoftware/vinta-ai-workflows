/**
 * `GET /api/hello` (SPEC §25.1): the one route that answers without a token. Used to find which of
 * a daemon's addresses this phone can reach, and to check a typed address before pairing.
 */
export interface Hello {
  readonly protocol: number
  readonly project: string
  readonly version: string
}

/** The device protocol this app speaks (`DEVICE_PROTOCOL` in maestro). */
export const DEVICE_PROTOCOL = 1

const TIMEOUT_MS = 3_000

/** `http://<host>:<port>`, bracketing an IPv6 literal. */
export function originOf(host: string, port: number): string {
  const bare = host.replace(/^\[|\]$/g, '')
  return `http://${bare.includes(':') ? `[${bare}]` : bare}:${port}`
}

/** `null` when nothing answered in time, or what answered is not a maestro `ui`. */
export async function hello(origin: string, timeoutMs: number = TIMEOUT_MS): Promise<Hello | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${origin}/api/hello`, { signal: controller.signal })
    if (!response.ok) return null
    const body: unknown = await response.json()
    if (
      typeof body === 'object' && body !== null &&
      typeof (body as Hello).protocol === 'number' &&
      typeof (body as Hello).project === 'string' &&
      typeof (body as Hello).version === 'string'
    ) {
      return body as Hello
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
