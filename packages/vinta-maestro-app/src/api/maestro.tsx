/**
 * The connection to the daemon in front, and maestro's own clients bound to it.
 *
 * The clients are the web page's (packages/vinta-ai-maestro/ui/src/*-client.ts), run here
 * unchanged: same routes, same request validation, same zod schemas on every response. A field
 * that changes shape in maestro fails here the way it fails on the page. They take an origin and
 * a token; this module finds the origin — the first of the daemon's addresses whose
 * `GET /api/hello` answers — and reads the token from the keychain.
 *
 * Errors from those clients carry the route and the status, never a body (SPEC §11). A `401` means
 * the operator revoked this device, and the provider says so instead of retrying.
 */
import { onlineManager, useQueryClient } from '@tanstack/react-query'
import * as Network from 'expo-network'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AppState } from 'react-native'

import { createArchitecturesClient, type ArchitecturesClient } from '../../../vinta-ai-maestro/ui/src/architectures-client.ts'
import { createAuthoringClient, type AuthoringClient } from '../../../vinta-ai-maestro/ui/src/authoring-client.ts'
import { createClient, type Client } from '../../../vinta-ai-maestro/ui/src/client.ts'
import { createPlansClient, type PlansClient } from '../../../vinta-ai-maestro/ui/src/plans-client.ts'
import { useDaemons, type PairedDaemon } from '../daemons/store'
import { createAttentionClient, type AttentionClient } from './attention'
import { hello, originOf } from './hello'

export interface Clients {
  readonly runs: Client
  readonly authoring: AuthoringClient
  readonly plans: PlansClient
  readonly architectures: ArchitecturesClient
  readonly attention: AttentionClient
}

/**
 * - `none`: nothing paired.
 * - `connecting`: looking for an address that answers.
 * - `online`: one did; `clients` work.
 * - `unreachable`: the phone has a network, the daemon did not answer on any address.
 * - `offline`: the phone has no network.
 * - `revoked`: the daemon answered 401 — this device was removed on the computer.
 */
export type ConnectionStatus = 'none' | 'connecting' | 'online' | 'unreachable' | 'offline' | 'revoked'

export interface Maestro {
  readonly daemon: PairedDaemon | null
  readonly status: ConnectionStatus
  readonly origin: string | null
  readonly clients: Clients | null
  /** When a read last succeeded, for "showing what was synced N min ago". */
  readonly lastSync: number | null
  readonly version: string | null
  readonly retry: () => void
  /** Called by the query layer: a successful read, or a 401. */
  readonly report: (outcome: 'ok' | 'unauthorized' | 'unreachable') => void
}

const MaestroContext = createContext<Maestro | null>(null)
const RETRY_MS = 15_000

export function MaestroProvider({ children }: { children: ReactNode }) {
  const { current, token: readToken, update } = useDaemons()
  const network = Network.useNetworkState()
  const queryClient = useQueryClient()
  const [status, setStatus] = useState<ConnectionStatus>(current === null ? 'none' : 'connecting')
  const [origin, setOrigin] = useState<string | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [version, setVersion] = useState<string | null>(null)
  const [lastSync, setLastSync] = useState<number | null>(null)
  const [attempt, setAttempt] = useState(0)
  const daemonId = current?.id ?? null
  const currentRef = useRef(current)
  currentRef.current = current

  const offline = network.isConnected === false || network.isInternetReachable === false && network.type === Network.NetworkStateType.NONE

  useEffect(() => {
    onlineManager.setOnline(!offline)
  }, [offline])

  // Resolve an origin for the current daemon: on a switch, a network change, a retry.
  useEffect(() => {
    const daemon = currentRef.current
    if (daemon === null) {
      setStatus('none')
      setOrigin(null)
      return
    }
    if (offline) {
      setStatus('offline')
      return
    }
    let cancelled = false
    setStatus((s) => (s === 'online' ? s : 'connecting'))
    void (async () => {
      const secret = await readToken(daemon.id)
      if (cancelled) return
      if (secret === null) {
        setStatus('revoked')
        return
      }
      for (const host of daemon.addresses) {
        const candidate = originOf(host, daemon.port)
        const answer = await hello(candidate)
        if (cancelled) return
        if (answer !== null) {
          // Does this device's token still work here? A revoked one is 401 (SPEC §25.3).
          const self = await fetch(`${candidate}/api/devices/self`, { headers: { authorization: `Bearer ${secret}` } }).catch(() => null)
          if (cancelled) return
          if (self?.status === 401) {
            setStatus('revoked')
            return
          }
          setToken(secret)
          setOrigin(candidate)
          setVersion(answer.version)
          setStatus('online')
          if (daemon.addresses[0] !== host) {
            update(daemon.id, { addresses: [host, ...daemon.addresses.filter((a) => a !== host)] })
          }
          return
        }
      }
      setStatus('unreachable')
    })()
    return () => {
      cancelled = true
    }
  }, [daemonId, offline, attempt, readToken, update])

  // Keep trying while unreachable, and re-check when the app comes back to the front.
  useEffect(() => {
    if (status !== 'unreachable') return
    const timer = setInterval(() => setAttempt((n) => n + 1), RETRY_MS)
    return () => clearInterval(timer)
  }, [status])
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') setAttempt((n) => n + 1)
    })
    return () => sub.remove()
  }, [])

  // A different daemon is different data: nothing cached for the last one may show for this one.
  useEffect(() => {
    queryClient.clear()
    setLastSync(null)
  }, [daemonId, queryClient])

  const clients = useMemo<Clients | null>(() => {
    if (origin === null || token === null || status === 'revoked') return null
    return {
      runs: createClient(origin, token),
      authoring: createAuthoringClient(origin, token),
      plans: createPlansClient(origin, token),
      architectures: createArchitecturesClient(origin, token),
      attention: createAttentionClient(origin, token),
    }
  }, [origin, token, status])

  const retry = useCallback(() => setAttempt((n) => n + 1), [])
  const report = useCallback((outcome: 'ok' | 'unauthorized' | 'unreachable') => {
    if (outcome === 'ok') {
      setLastSync(Date.now())
      setStatus((s) => (s === 'unreachable' || s === 'connecting' ? 'online' : s))
    } else if (outcome === 'unauthorized') setStatus('revoked')
    else setStatus((s) => (s === 'online' ? 'unreachable' : s))
  }, [])

  const value = useMemo<Maestro>(
    () => ({ daemon: current, status, origin, clients, lastSync, version, retry, report }),
    [current, status, origin, clients, lastSync, version, retry, report],
  )
  return <MaestroContext.Provider value={value}>{children}</MaestroContext.Provider>
}

export function useMaestro(): Maestro {
  const maestro = useContext(MaestroContext)
  if (maestro === null) throw new Error('useMaestro outside MaestroProvider')
  return maestro
}

/** The status code the web clients put in their error messages (`<route>: daemon answered 401`). */
export function statusOf(error: unknown): number | null {
  if (!(error instanceof Error)) return null
  // The authoring clients throw `AuthoringRefused` with the refusal's code instead of a status.
  const code = (error as { code?: unknown }).code
  if (code === 'unauthorized') return 401
  if (code === 'device_forbidden') return 403
  const m = /daemon answered (\d{3})/.exec(error.message)
  if (m !== null) return Number(m[1])
  return null
}

/** A fetch that never reached the daemon (`TypeError: Network request failed` in React Native). */
export function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof Error && /network request failed|aborted/i.test(error.message))
}
