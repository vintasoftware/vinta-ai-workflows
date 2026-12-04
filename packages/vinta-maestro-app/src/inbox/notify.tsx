/**
 * Local notifications for new Needs you items, raised by the app after it reads them from the
 * daemon: nothing passes through a push service.
 *
 * The text is the kind of item and the ids, never the question or any repository text, the same
 * default the desktop evaluation set for the OS channel: a lock screen is not where an agent's
 * question belongs. Tapping one opens the item. Only fires while the app runs; waking a closed app
 * needs the opt-in push relay (SPEC §25.4).
 */
import * as Notifications from 'expo-notifications'
import { router } from 'expo-router'
import { useEffect, useRef } from 'react'
import { Platform } from 'react-native'

import { useMaestro } from '../api/maestro'
import { useAttention, type AttentionItem } from './attention'

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
})

const KIND_TEXT: Record<AttentionItem['kind'], string> = {
  question: 'A phase is waiting for you',
  failed: 'A phase failed',
  interrupted: 'A run was interrupted',
  answers: 'An interview round is ready',
  review: 'Ready for your review',
  feedback: 'A prototype is waiting for feedback',
  stalled: 'A session stalled',
}

/** Which per-daemon toggle covers an item (Daemon screen → Notifications). */
const TOGGLE: Record<AttentionItem['kind'], 'questions' | 'failures' | 'reviews'> = {
  question: 'questions',
  answers: 'questions',
  failed: 'failures',
  interrupted: 'failures',
  stalled: 'failures',
  review: 'reviews',
  feedback: 'reviews',
}

export function AttentionNotifier() {
  const { daemon } = useMaestro()
  const { items } = useAttention()
  const seen = useRef<Set<string> | null>(null)
  const seenFor = useRef<string | null>(null)

  useEffect(() => {
    if (Platform.OS === 'android') {
      void Notifications.setNotificationChannelAsync('attention', {
        name: 'Needs you',
        importance: Notifications.AndroidImportance.HIGH,
      }).catch(() => {})
    }
    const sub = Notifications.addNotificationResponseReceivedListener((response) => {
      const href = response.notification.request.content.data?.href
      if (typeof href === 'string' && href.startsWith('/')) router.push(href as never)
    })
    return () => sub.remove()
  }, [])

  useEffect(() => {
    if (daemon === null) return
    // The first read of a daemon is what was already waiting: it fills the inbox, not the lock screen.
    if (seenFor.current !== daemon.id || seen.current === null) {
      seenFor.current = daemon.id
      seen.current = items.length === 0 ? null : new Set(items.map((i) => i.key))
      return
    }
    const fresh = items.filter((i) => !seen.current!.has(i.key))
    for (const item of fresh) {
      seen.current.add(item.key)
      if (!daemon.notify[TOGGLE[item.kind]]) continue
      void notify(daemon.project, item)
    }
  }, [daemon, items])

  return null
}

async function notify(project: string, item: AttentionItem): Promise<void> {
  try {
    const { granted } = await Notifications.getPermissionsAsync()
    if (!granted) return
    await Notifications.scheduleNotificationAsync({
      content: {
        title: KIND_TEXT[item.kind],
        body: `${project} · ${idsOf(item)}`,
        data: { href: hrefString(item) },
      },
      trigger: Platform.OS === 'android' ? { channelId: 'attention' } : null,
    })
  } catch {
    // A notification that can't be shown is still in the inbox.
  }
}

/** The ids the item points at, nothing else (no names: a phase name is plan prose). */
function idsOf(item: AttentionItem): string {
  const params = typeof item.href === 'object' && 'params' in item.href ? (item.href.params as Record<string, string>) : {}
  return Object.values(params).join(' / ')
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
