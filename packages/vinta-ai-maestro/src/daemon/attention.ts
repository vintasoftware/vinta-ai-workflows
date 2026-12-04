/**
 * `GET /api/attention` and its stream (§9.1, §10): what is waiting on a
 * person, across every run and authoring session `ui` serves.
 *
 * The browser inbox, the installed page's badge and Maestro Desktop all read
 * these two routes instead of folding journal frames of their own. They are
 * also the only routes the **attention token** reaches: a reader that should
 * know *that* something is waiting, and never what it says or how to act on it.
 */
import type { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { AttentionChange, AttentionFeed } from '../attention/feed.ts'

const PING_MS = 15_000

const ATTENTION_PATHS = new Set(['/api/attention', '/api/attention/events'])

/** The attention token's whole reach: the two reads below. */
export function attentionTokenMayReach(method: string, path: string): boolean {
  return (method === 'GET' || method === 'HEAD') && ATTENTION_PATHS.has(path)
}

export function registerAttentionRoutes(app: Hono, feed: AttentionFeed): void {
  app.get('/api/attention', (c) => c.json(feed.snapshot()))

  /**
   * `snapshot` first, then one `change` per refresh that changed anything.
   * A client that reconnects gets a fresh snapshot, so nothing is replayed and
   * nothing is missed: the snapshot is the state, the changes are news.
   */
  app.get('/api/attention/events', (c) =>
    streamSSE(c, async (stream) => {
      const queue: (readonly AttentionChange[])[] = []
      let wake: (() => void) | null = null
      const unsubscribe = feed.subscribe((changes) => {
        queue.push(changes)
        wake?.()
      })
      stream.onAbort(() => {
        unsubscribe()
        wake?.()
      })
      try {
        await stream.writeSSE({ event: 'snapshot', data: JSON.stringify(feed.snapshot()) })
        while (!stream.aborted) {
          const next = queue.shift()
          if (next !== undefined) {
            await stream.writeSSE({ event: 'change', data: JSON.stringify({ changes: next }) })
            continue
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, PING_MS)
            wake = () => {
              clearTimeout(timer)
              resolve()
            }
          })
          wake = null
          if (queue.length === 0 && !stream.aborted) await stream.write(': ping\n\n')
        }
      } finally {
        unsubscribe()
      }
    }),
  )
}
