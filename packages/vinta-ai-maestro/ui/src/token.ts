/**
 * Where the page's token comes from (§10).
 *
 * In a browser it is the URL's `?token=`, as `ui` printed it. Inside Maestro
 * Desktop no URL carries it: the app injects it into that project's window
 * before the page loads (an initialization script scoped to the window), so it
 * never appears in an address bar, a history entry or a screenshot of one.
 * Read once, never stored, never logged.
 */

/** What the desktop app defines on the window it opens for a project. */
interface DesktopBridge {
  readonly token?: unknown
}

export function currentToken(): string {
  const bridge = (globalThis as { __VINTA_AI_MAESTRO__?: DesktopBridge }).__VINTA_AI_MAESTRO__
  if (typeof bridge?.token === 'string' && bridge.token !== '') return bridge.token
  return new URLSearchParams(globalThis.location?.search ?? '').get('token') ?? ''
}

/** Whether the page is running inside Maestro Desktop. */
export function inDesktopApp(): boolean {
  return (globalThis as { __VINTA_AI_MAESTRO__?: DesktopBridge }).__VINTA_AI_MAESTRO__ !== undefined
}
