/**
 * Where an attention item goes once it is a person's: the OS channel, today.
 *
 * One sink per process, one delivery per key. The run job hands it the items
 * its journal releases (`run-watcher.ts`); the `ui` hands it the items its
 * authoring sessions release (`AuthoringHost`). A future relay or the desktop
 * app is another implementation of `AttentionSink`, reading the same items.
 *
 * **Quiet while someone else notifies.** `quiet()` is asked on every delivery,
 * so a sink can stand down while the desktop app is the notifier for this
 * project (phase 3) and pick up again when it is gone, without a restart.
 *
 * Logged with an opaque key and the kind only: an id can name a client or a
 * dataset (§11), so the log says *that* something was delivered, not about what.
 */
import { createHash } from 'node:crypto'

import type { Logger } from '../log/index.ts'
import { createOsNotifier, notifyDetailFrom, type Notification, type Notifier, type NotifyDetail } from '../executor/notify.ts'
import type { AttentionItem, AttentionReason } from './attention.ts'

export interface AttentionSink {
  /** Announce `item` with `reason`. Once per key; a repeat is ignored. Never throws. */
  deliver(item: AttentionItem, reason: AttentionReason): void
}

export interface OsAttentionSinkOptions {
  readonly notifier?: Notifier
  readonly detail?: NotifyDetail
  /** How many items are open, for `minimal` detail's count. */
  readonly openCount?: () => number
  /** True while another process is the notifier. Asked per delivery. */
  readonly quiet?: () => boolean
  readonly logger?: Logger
}

/** A short digest of a key, for logs: the same item gives the same digest, and nothing readable. */
export function opaqueKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 12)
}

/** The notification an item is announced with. Identifiers and a fixed reason only. */
export function notificationFor(item: AttentionItem, reason: AttentionReason, detail: NotifyDetail, openCount = 1): Notification {
  const { runId, nodeId, authoringId } = item.scope
  const scoped: Pick<Notification, 'scope' | 'id'> =
    authoringId !== undefined
      ? { scope: 'session', id: authoringId }
      : nodeId !== undefined
        ? { scope: 'node', id: nodeId }
        : { scope: 'run', id: runId ?? '' }
  return detail === 'minimal' ? { ...scoped, reason, openCount } : { ...scoped, reason }
}

export function createOsAttentionSink(options: OsAttentionSinkOptions = {}): AttentionSink {
  const notifier = options.notifier ?? createOsNotifier()
  const detail = options.detail ?? notifyDetailFrom()
  const delivered = new Set<string>()
  return {
    deliver(item, reason) {
      if (delivered.has(item.key)) return
      delivered.add(item.key)
      if (options.quiet?.() === true) {
        options.logger?.debug('attention.quiet', { key: opaqueKey(item.key), kind: item.kind })
        return
      }
      const notification = notificationFor(item, reason, detail, options.openCount?.() ?? 1)
      void notifier.notify(notification).then(
        (shown) => options.logger?.info('attention.delivered', { key: opaqueKey(item.key), kind: item.kind, shown }),
        () => options.logger?.info('attention.delivered', { key: opaqueKey(item.key), kind: item.kind, shown: false }),
      )
    },
  }
}
