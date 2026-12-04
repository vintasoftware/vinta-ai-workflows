/**
 * The page's reader of `/api/attention/events` (§9.1, §10).
 *
 * One stream for the whole page, whatever view is on screen: `ui` keeps the
 * attention projection over every run and authoring session, and this hands
 * what it says to the notifier. It replaced a watcher that opened an event
 * socket per running run and folded the frames in the tab.
 */
import { useEffect } from 'react'
import type { AttentionChange, AttentionEntry } from '../../src/attention/feed.ts'
import { AttentionChangesSchema, AttentionSnapshotSchema } from '../../src/attention/wire.ts'
import { notifier } from './notifications.ts'

export interface AttentionHandlers {
  /** The state on (re)connect. */
  readonly onSnapshot: (items: readonly AttentionEntry[]) => void
  /** What opened and closed since. */
  readonly onChanges: (changes: readonly AttentionChange[]) => void
}

/** Subscribes to the feed. Returns the unsubscribe. `EventSource` reconnects on its own. */
export type AttentionSource = (handlers: AttentionHandlers) => () => void

/** The page's source: the daemon's stream, the token in the query as every page read carries it. */
export function attentionSource(origin: string, token: string): AttentionSource | undefined {
  if (typeof EventSource === 'undefined') return undefined
  return (handlers) => {
    const source = new EventSource(`${origin}/api/attention/events?token=${encodeURIComponent(token)}`)
    source.addEventListener('snapshot', (event) => {
      const parsed = AttentionSnapshotSchema.safeParse(parse((event as MessageEvent<string>).data))
      if (parsed.success) handlers.onSnapshot(parsed.data.items)
    })
    source.addEventListener('change', (event) => {
      const parsed = AttentionChangesSchema.safeParse(parse((event as MessageEvent<string>).data))
      if (parsed.success) handlers.onChanges(parsed.data.changes)
    })
    return () => source.close()
  }
}

/** Feeds the notifier for as long as the app is mounted. */
export function useAttention(source: AttentionSource | undefined): void {
  useEffect(() => {
    if (source === undefined) return
    return source({
      onSnapshot: (items) => notifier.snapshot(items),
      onChanges: (changes) => notifier.apply(changes),
    })
  }, [source])
}

/** A frame this page cannot read is dropped; the next snapshot catches up. */
function parse(data: string): unknown {
  try {
    return JSON.parse(data)
  } catch {
    return null
  }
}
