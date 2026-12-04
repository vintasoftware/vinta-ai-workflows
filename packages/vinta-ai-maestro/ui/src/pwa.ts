/**
 * The installable half of the page (§10): the service worker and the badge.
 *
 * Registered only in a secure context — `localhost`, `127.0.0.1`, HTTPS —
 * because browsers refuse a worker anywhere else, and a plain-HTTP LAN origin
 * is already the inbox's `insecure` state.
 */

let registration: ServiceWorkerRegistration | null = null

/** Registers `sw.js` once, and routes its notification clicks to the page. */
export function registerServiceWorker(onNavigate: (route: string, key: string | null) => void): void {
  const container = (globalThis.navigator as Navigator | undefined)?.serviceWorker
  if (container === undefined || globalThis.isSecureContext !== true) return
  container.addEventListener('message', (event: MessageEvent) => {
    const data = event.data as { type?: unknown; route?: unknown; key?: unknown } | null
    if (data?.type !== 'maestro:navigate' || typeof data.route !== 'string') return
    onNavigate(data.route, typeof data.key === 'string' ? data.key : null)
  })
  container.register('./sw.js').then(
    (registered) => {
      registration = registered
    },
    () => {
      // No worker: notifications fall back to the page's own constructor.
    },
  )
}

/** The worker's registration, once it is there. */
export function serviceWorkerRegistration(): ServiceWorkerRegistration | null {
  return registration
}

/**
 * The app icon's badge: how many inbox rows are unread. A browser without the
 * Badging API, or one that refuses it (it needs notification permission on
 * macOS), simply shows none.
 */
export function setBadge(count: number): void {
  const nav = globalThis.navigator as
    | (Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> })
    | undefined
  try {
    const pending = count > 0 ? nav?.setAppBadge?.(count) : nav?.clearAppBadge?.()
    void pending?.catch(() => {})
  } catch {
    // A badge is a courtesy.
  }
}
