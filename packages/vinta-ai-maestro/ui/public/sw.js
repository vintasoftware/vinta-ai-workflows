/*
 * Maestro's service worker (SPEC §9.1, §10). Two jobs and nothing else:
 *
 * - Notifications posted through `registration.showNotification`, which an
 *   installed app needs (Chrome 152+ on macOS attributes them to the app).
 * - Their click: focus the page and hand it the route, which is a fragment and
 *   never carries the token. With no page open, open the app at that route.
 *
 * No fetch handler and no cache: the page needs the daemon, so there is no
 * offline mode to offer, and a cached shell could outlive the `ui` it came from.
 */
const ROUTE = /^#\/[A-Za-z0-9._/-]*$/

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data ?? {}
  const route = typeof data.route === 'string' && ROUTE.test(data.route) ? data.route : '#/'
  const key = typeof data.key === 'string' ? data.key : null
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const page = windows.find((client) => new URL(client.url).origin === self.location.origin)
      if (page !== undefined) {
        await page.focus()
        page.postMessage({ type: 'maestro:navigate', route, key })
        return
      }
      await self.clients.openWindow(new URL(route, self.registration.scope).href)
    })(),
  )
})
