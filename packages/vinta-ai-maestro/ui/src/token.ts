/**
 * Where the page's token comes from (§10).
 *
 * - **Maestro Desktop's window:** no URL carries it. The app injects it into
 *   that project's window before the page loads (an initialization script
 *   scoped to the window), so it never appears in an address bar, a history
 *   entry or a screenshot of one.
 * - **A browser tab `ui` printed the URL for:** the URL's `?token=`.
 * - **A browser tab opened from a one-time link** (`/open/<ticket>`, which is
 *   how the app's "Open in browser" works): the tab's `sessionStorage`, where
 *   the redeemed link put it. It belongs to that tab, is gone when the tab
 *   closes, and is never sent anywhere on its own.
 *
 * Never logged, and never written anywhere by the page itself.
 */

/** What the desktop app defines on the window it opens for a project. */
interface DesktopBridge {
  readonly token?: unknown
}

/** Where a redeemed one-time link leaves the token. `src/daemon/open-link.ts` writes it. */
const OPENED_TOKEN_KEY = 'vinta-ai-maestro.token'

export function currentToken(): string {
  const bridge = (globalThis as { __VINTA_AI_MAESTRO__?: DesktopBridge }).__VINTA_AI_MAESTRO__
  if (typeof bridge?.token === 'string' && bridge.token !== '') return bridge.token
  const fromUrl = new URLSearchParams(globalThis.location?.search ?? '').get('token')
  if (fromUrl !== null && fromUrl !== '') return fromUrl
  return openedToken()
}

function openedToken(): string {
  try {
    return globalThis.sessionStorage?.getItem(OPENED_TOKEN_KEY) ?? ''
  } catch {
    // Storage refused (a sandboxed frame, a locked-down profile): there is no token here.
    return ''
  }
}

/** Whether the page is running inside Maestro Desktop. */
export function inDesktopApp(): boolean {
  return (globalThis as { __VINTA_AI_MAESTRO__?: DesktopBridge }).__VINTA_AI_MAESTRO__ !== undefined
}
