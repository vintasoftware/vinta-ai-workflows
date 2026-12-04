/**
 * The daemons this device has paired with, and which one is in front.
 *
 * Everything persists in the OS keychain (expo-secure-store): the list under one key, with no
 * secret in it, and each device token under a key of its own. Nothing else the app reads from a
 * daemon — runs, transcripts, specs — is written to the device; it lives in memory for as long as
 * a screen needs it (SPEC §11: repository contents stay in the project).
 */
import * as SecureStore from 'expo-secure-store'
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

export interface PairedDaemon {
  /** The device id the daemon gave this pairing. Unique per daemon and device. */
  readonly id: string
  readonly project: string
  /** What to call the machine: its `.local` name, or the address it was added by. */
  readonly host: string
  /** Hosts to try, best first: the last one that answered, then the rest from pairing. */
  readonly addresses: readonly string[]
  readonly port: number
  /** This device's name as the daemon knows it. */
  readonly deviceName: string
  readonly pairedAt: string
  /** Per-daemon notification choices (Daemon screen). */
  readonly notify: { readonly questions: boolean; readonly failures: boolean; readonly reviews: boolean; readonly finished: boolean }
}

export const DEFAULT_NOTIFY: PairedDaemon['notify'] = { questions: true, failures: true, reviews: true, finished: false }

const INDEX_KEY = 'maestro.daemons'
const CURRENT_KEY = 'maestro.current'
const tokenKey = (id: string): string => `maestro.token.${id.replace(/[^A-Za-z0-9._-]/g, '_')}`

interface DaemonsState {
  readonly ready: boolean
  readonly daemons: readonly PairedDaemon[]
  readonly current: PairedDaemon | null
  readonly select: (id: string) => void
  /** Stores a fresh pairing and makes it current. */
  readonly add: (daemon: PairedDaemon, token: string) => Promise<void>
  readonly update: (id: string, patch: Partial<Omit<PairedDaemon, 'id'>>) => void
  /** Forgets the daemon here. Revoking it on the daemon is the operator's (Settings → Devices). */
  readonly forget: (id: string) => Promise<void>
  readonly token: (id: string) => Promise<string | null>
}

const DaemonsContext = createContext<DaemonsState | null>(null)

export function DaemonsProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  const [daemons, setDaemons] = useState<readonly PairedDaemon[]>([])
  const [currentId, setCurrentId] = useState<string | null>(null)

  useEffect(() => {
    void (async () => {
      try {
        const raw = await SecureStore.getItemAsync(INDEX_KEY)
        const list = raw === null ? [] : (JSON.parse(raw) as PairedDaemon[])
        setDaemons(list.map((d) => ({ ...d, notify: { ...DEFAULT_NOTIFY, ...d.notify } })))
        const current = await SecureStore.getItemAsync(CURRENT_KEY)
        setCurrentId(current ?? list[0]?.id ?? null)
      } catch {
        // An unreadable store is an empty one: the app offers pairing again.
        setDaemons([])
      } finally {
        setReady(true)
      }
    })()
  }, [])

  const persist = useCallback((list: readonly PairedDaemon[]) => {
    SecureStore.setItemAsync(INDEX_KEY, JSON.stringify(list)).catch(() => {})
  }, [])

  const select = useCallback((id: string) => {
    setCurrentId(id)
    SecureStore.setItemAsync(CURRENT_KEY, id).catch(() => {})
  }, [])

  const add = useCallback(
    async (daemon: PairedDaemon, token: string) => {
      await SecureStore.setItemAsync(tokenKey(daemon.id), token)
      setDaemons((list) => {
        const next = [...list.filter((d) => d.id !== daemon.id), daemon]
        persist(next)
        return next
      })
      select(daemon.id)
    },
    [persist, select],
  )

  const update = useCallback(
    (id: string, patch: Partial<Omit<PairedDaemon, 'id'>>) => {
      setDaemons((list) => {
        const next = list.map((d) => (d.id === id ? { ...d, ...patch } : d))
        persist(next)
        return next
      })
    },
    [persist],
  )

  const forget = useCallback(
    async (id: string) => {
      await SecureStore.deleteItemAsync(tokenKey(id)).catch(() => {})
      setDaemons((list) => {
        const next = list.filter((d) => d.id !== id)
        persist(next)
        if (currentId === id) {
          const fallback = next[0]?.id ?? null
          setCurrentId(fallback)
          if (fallback === null) SecureStore.deleteItemAsync(CURRENT_KEY).catch(() => {})
          else SecureStore.setItemAsync(CURRENT_KEY, fallback).catch(() => {})
        }
        return next
      })
    },
    [currentId, persist],
  )

  const token = useCallback((id: string) => SecureStore.getItemAsync(tokenKey(id)), [])

  const value = useMemo<DaemonsState>(
    () => ({
      ready,
      daemons,
      current: daemons.find((d) => d.id === currentId) ?? daemons[0] ?? null,
      select,
      add,
      update,
      forget,
      token,
    }),
    [ready, daemons, currentId, select, add, update, forget, token],
  )
  return <DaemonsContext.Provider value={value}>{children}</DaemonsContext.Provider>
}

export function useDaemons(): DaemonsState {
  const state = useContext(DaemonsContext)
  if (state === null) throw new Error('useDaemons outside DaemonsProvider')
  return state
}
