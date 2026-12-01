/**
 * Where maestro is, read from the variables it starts `prototype-lab dev` with
 * (SPEC §22.3).
 *
 * **The project's tabs module reads them, not this package.** Vite pre-bundles
 * a dependency once and the browser caches that bundle as immutable, so an
 * `import.meta.env` read in here would keep the first server's token after
 * maestro restarted the server with a new one, and every request would be
 * refused. The project's own module is transformed afresh by each server, so
 * it passes `import.meta.env` to `maestroTabs` and the token is always the
 * running server's.
 *
 * Without all three, the server was started by hand: the tab says so and goes
 * looking for nothing. The token is scoped to one session's `/prototype`
 * routes, so holding it in the page reaches nothing else of maestro's.
 */
export interface TabConfig {
  /** The daemon's origin. */
  readonly url: string
  readonly session: string
  readonly token: string
}

export const ENV_NAMES = {
  url: 'VITE_VINTA_AI_MAESTRO_URL',
  session: 'VITE_VINTA_AI_MAESTRO_SESSION',
  token: 'VITE_VINTA_AI_MAESTRO_TOKEN',
} as const

type Env = Readonly<Record<string, unknown>>

const SESSION = /^proto-\d{8}-[0-9a-f]{6}$/

/** The configuration in `env`, or null when this server was not started by maestro. */
export function configFrom(env: Env): TabConfig | null {
  const url = env[ENV_NAMES.url]
  const session = env[ENV_NAMES.session]
  const token = env[ENV_NAMES.token]
  if (typeof url !== 'string' || typeof session !== 'string' || typeof token !== 'string')
    return null
  if (!SESSION.test(session) || token === '') return null
  let origin: string
  try {
    origin = new URL(url).origin
  } catch {
    return null
  }
  return { url: origin, session, token }
}
