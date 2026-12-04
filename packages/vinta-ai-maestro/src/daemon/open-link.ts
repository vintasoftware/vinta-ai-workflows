/**
 * One-time open links (§10): how something holding the operator token opens
 * the page in a browser without putting the token in a URL.
 *
 * Maestro Desktop holds each project's token in memory and loads its window
 * through an initialization script, so no URL it opens ever carries one. "Open
 * in browser" needs the same property for an ordinary browser tab, which the
 * app does not control. So the holder asks for a ticket (`POST /api/open-link`,
 * operator token only) and opens `/open/<ticket>` instead:
 *
 * - **A ticket is not the token.** 128 random bits, good for one request and
 *   for {@link OPEN_LINK_TTL_MS} at most. The link the app hands the operating
 *   system, which ends up in a process's argv, a shell history or the browser's
 *   history, is spent by the time anything could read it there.
 * - **Redeeming it hands the token to that tab only.** The answer is a tiny
 *   page that puts the token in the tab's `sessionStorage` and replaces itself
 *   with the app. `sessionStorage` belongs to one tab and is gone when it
 *   closes. It is not a cookie, so the browser never attaches it to a request
 *   on its own, and the API stays header-authenticated. The page is
 *   `no-store` and sends no referrer.
 * - **A spent, expired or unknown ticket all answer the same 404.**
 *
 * Tickets live in this process's memory and nowhere else. A restarted `ui`
 * has a new token, so a ticket from before it would be useless anyway.
 */
import { randomBytes } from 'node:crypto'

/** How long a ticket can wait to be opened. Long enough for a browser to start cold. */
export const OPEN_LINK_TTL_MS = 60_000

/** The path a ticket is redeemed at. */
export const OPEN_LINK_PREFIX = '/open/'

/** The `sessionStorage` key the page reads the token from (`ui/src/token.ts`). */
export const OPEN_LINK_STORAGE_KEY = 'vinta-ai-maestro.token'

/**
 * A route the redeemed page lands on: a hash route the client owns. Narrow on
 * purpose, since it is written into a script: no quotes, no angle brackets.
 */
const ROUTE = /^#\/[A-Za-z0-9/_.~-]*$/

/** The most tickets waiting at once. Each one is a click, so this is never reached by a person. */
const MAX_WAITING = 64

export interface OpenLinks {
  /** A fresh ticket for `route` (`#/…`, or `null` for the home view), or `null` when the route is not one. */
  mint(route: string | null): string | null
  /** The redeemed page for `ticket`, once, or `null`. */
  redeem(ticket: string): string | null
}

export function createOpenLinks(token: string, now: () => number = Date.now): OpenLinks {
  const waiting = new Map<string, { readonly route: string; readonly expires: number }>()

  const sweep = (): void => {
    const at = now()
    for (const [ticket, entry] of waiting) if (entry.expires <= at) waiting.delete(ticket)
  }

  return {
    mint(route) {
      if (route !== null && !ROUTE.test(route)) return null
      sweep()
      if (waiting.size >= MAX_WAITING) {
        const oldest = waiting.keys().next().value
        if (oldest !== undefined) waiting.delete(oldest)
      }
      const ticket = randomBytes(16).toString('base64url')
      waiting.set(ticket, { route: route ?? '', expires: now() + OPEN_LINK_TTL_MS })
      return ticket
    },
    redeem(ticket) {
      const entry = waiting.get(ticket)
      if (entry === undefined) return null
      waiting.delete(ticket)
      if (entry.expires <= now()) return null
      return redeemedPage(token, entry.route)
    },
  }
}

/**
 * The page a ticket answers with. The token is base64url and the route matched
 * {@link ROUTE}, so neither can close the string or the script it sits in;
 * `JSON.stringify` quotes them anyway.
 */
function redeemedPage(token: string, route: string): string {
  const store = `sessionStorage.setItem(${JSON.stringify(OPEN_LINK_STORAGE_KEY)}, ${JSON.stringify(token)})`
  return [
    '<!doctype html>',
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    '<title>vinta-ai-maestro</title>',
    `<script>${store};location.replace(${JSON.stringify(`/${route}`)})</script>`,
    '<noscript>maestro needs JavaScript.</noscript>',
  ].join('\n')
}
