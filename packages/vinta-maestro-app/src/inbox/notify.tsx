/**
 * Local notifications for new Needs you items, raised by the app after it reads them from the
 * daemon: nothing passes through a push service.
 *
 * A notification says what needs doing: the item's title (the phase, the feature) and its detail
 * (the agent's question, why a session stopped), so the person can tell from the banner whether to
 * pick the phone up. Unlike maestro's OS channel (SPEC §11) it carries that text, because the phone
 * decides what a locked screen shows: iOS's Show Previews defaults to When Unlocked, and the Android
 * channel is private, so a secure lock screen shows "Maestro" and hides the text until unlocked. The
 * text stays on the device: the app raises these itself, nothing passes through a push service.
 *
 * An item is new when its key is: maestro keys it by the journalled thing it announces, so a daemon
 * restart announces nothing twice. A new item waits up to `LABEL_WAIT_MS` for its labels, so a
 * notification is not just ids. Tapping one opens the item. Only fires while the app runs; waking a
 * closed app needs the opt-in push relay (SPEC §25.4).
 */
import * as Notifications from 'expo-notifications'
import { router } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { Platform } from 'react-native'

import { useMaestro } from '../api/maestro'
import type { PairedDaemon } from '../daemons/store'
import { useAttention, type AttentionItem } from './attention'

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
})

/** How long a new item waits for its labels before it is announced with what it has. */
const LABEL_WAIT_MS = 8_000

/** Which per-daemon toggle covers an item (Daemon screen → Notifications). */
const TOGGLE: Record<AttentionItem['kind'], keyof PairedDaemon['notify']> = {
  question: 'questions',
  interview: 'questions',
  review: 'reviews',
  failed: 'failures',
  stalled: 'failures',
  capacity: 'failures',
  finished: 'finished',
}

export function AttentionNotifier() {
  const { daemon } = useMaestro()
  const { items, loading } = useAttention()
  const seen = useRef<Set<string> | null>(null)
  const seenFor = useRef<string | null>(null)
  /** New items waiting for their labels: key → when first seen. */
  const pending = useRef(new Map<string, number>())
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (Platform.OS === 'android') {
      void Notifications.setNotificationChannelAsync('attention', {
        name: 'Needs you',
        importance: Notifications.AndroidImportance.HIGH,
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
      }).catch(() => {})
    }
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      const href = response.notification.request.content.data?.href
      if (typeof href === 'string' && href.startsWith('/')) router.push(href as never)
    })
    return () => sub.remove()
  }, [])

  useEffect(() => {
    if (daemon === null || loading) return
    // The first read of a daemon is what was already waiting: it fills the inbox, not the lock screen.
    if (seenFor.current !== daemon.id || seen.current === null) {
      seenFor.current = daemon.id
      seen.current = new Set(items.map((i) => i.key))
      pending.current.clear()
      return
    }
    const now = Date.now()
    let waiting = false
    for (const item of items) {
      if (seen.current.has(item.key)) continue
      const first = pending.current.get(item.key) ?? now
      if (!item.labelled && now - first < LABEL_WAIT_MS) {
        pending.current.set(item.key, first)
        waiting = true
        continue
      }
      pending.current.delete(item.key)
      seen.current.add(item.key)
      if (daemon.notify[TOGGLE[item.kind]]) void notify(daemon.project, item)
    }
    if (!waiting) return
    const timer = setTimeout(() => setTick((n) => n + 1), LABEL_WAIT_MS)
    return () => clearTimeout(timer)
  }, [daemon, items, loading, tick])

  return null
}

async function notify(project: string, item: AttentionItem): Promise<void> {
  try {
    const { granted } = await Notifications.getPermissionsAsync()
    if (!granted) return
    const body = item.detail ?? item.subtitle
    await Notifications.scheduleNotificationAsync({
      content: {
        title: item.title,
        // iOS shows a subtitle line; Android has none, so the project leads the body there.
        ...(Platform.OS === 'ios' ? { subtitle: project, body } : { body: `${project} · ${body}` }),
        data: { href: hrefString(item) },
      },
      trigger: Platform.OS === 'android' ? { channelId: 'attention' } : null,
    })
  } catch {
    // A notification that can't be shown is still in the inbox.
  }
}

function hrefString(item: AttentionItem): string {
  if (typeof item.href === 'string') return item.href
  let path = String(item.href.pathname)
  const params = (item.href.params ?? {}) as Record<string, string>
  for (const [k, v] of Object.entries(params)) path = path.replace(`[${k}]`, encodeURIComponent(v))
  return path
}

/** Asks once, from an explicit control (Daemon screen), never on launch. */
export async function requestNotificationPermission(): Promise<boolean> {
  const { granted, canAskAgain } = await Notifications.getPermissionsAsync()
  if (granted) return true
  if (!canAskAgain) return false
  return (await Notifications.requestPermissionsAsync()).granted
}
