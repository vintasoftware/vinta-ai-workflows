/**
 * Reads and writes against the daemon in front, through react-query.
 *
 * Keys start with the daemon's id, so two daemons never share a cache entry. Every outcome is
 * reported to the connection: a success stamps "last synced", a 401 marks the device revoked, a
 * network failure marks the daemon unreachable. Reads keep their last data while offline, which is
 * what the read-only screens show; writes are refused while the connection is not live, and are
 * never queued (SPEC §25, the prototype's offline rule).
 */
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'

import { isNetworkError, statusOf, useMaestro, type Clients } from './maestro'

export interface DaemonQueryOptions<T = unknown> {
  /** Poll while the screen is mounted. A function gets the last data, to poll faster while it says something is live. */
  readonly refetchInterval?: number | false | ((data: T | undefined) => number | false)
  readonly enabled?: boolean
}

export function useDaemonQuery<T>(key: readonly unknown[], read: (clients: Clients) => Promise<T>, options: DaemonQueryOptions<T> = {}): UseQueryResult<T> {
  const { daemon, clients, report } = useMaestro()
  return useQuery({
    queryKey: [daemon?.id ?? 'none', ...key],
    enabled: clients !== null && (options.enabled ?? true),
    refetchInterval: (query) => {
      const interval = options.refetchInterval ?? false
      return typeof interval === 'function' ? interval(query.state.data) : interval
    },
    retry: (count, error) => statusOf(error) !== 401 && statusOf(error) !== 404 && count < 2,
    queryFn: async () => {
      if (clients === null) throw new Error('not connected')
      try {
        const value = await read(clients)
        report('ok')
        return value
      } catch (error) {
        if (statusOf(error) === 401) report('unauthorized')
        else if (isNetworkError(error)) report('unreachable')
        throw error
      }
    },
  })
}

/**
 * A write. `invalidate` lists the keys (without the daemon prefix) whose reads it changes. Throws
 * `not_connected` when the connection is not live: the caller disables its control in that state,
 * so this is the backstop.
 */
export function useDaemonMutation<A, T>(write: (clients: Clients, args: A) => Promise<T>, invalidate: readonly (readonly unknown[])[] = []) {
  const { daemon, clients, status, report } = useMaestro()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (args: A) => {
      if (clients === null || status !== 'online') throw new Error('not_connected')
      try {
        const value = await write(clients, args)
        report('ok')
        return value
      } catch (error) {
        if (statusOf(error) === 401) report('unauthorized')
        else if (isNetworkError(error)) report('unreachable')
        throw error
      }
    },
    onSettled: async () => {
      await Promise.all(invalidate.map((key) => queryClient.invalidateQueries({ queryKey: [daemon?.id ?? 'none', ...key] })))
    },
  })
}

/** A short, person-facing reason for a failed write. Never includes what was sent. */
export function describeError(error: unknown): string {
  if (error instanceof Error && error.message === 'not_connected') return 'Not connected to the daemon. Nothing was sent.'
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string') return REFUSALS[code] ?? `The daemon refused this (${code}).`
  const status = statusOf(error)
  if (status === 409) return 'Someone already did this from another device or the computer.'
  if (status === 403) return 'This device isn’t allowed to do that. Use the computer.'
  if (status === 401) return 'This device was removed on the computer. Pair again.'
  if (status !== null) return `The daemon answered ${status}.`
  if (isNetworkError(error)) return 'Couldn’t reach the daemon. Nothing was sent.'
  return 'Something went wrong. Nothing was sent.'
}

const REFUSALS: Record<string, string> = {
  session_closed: 'This session has ended.',
  not_waiting: 'The agent isn’t waiting for this any more.',
  skill_missing: 'The project is missing the skill this needs.',
  device_forbidden: 'This device isn’t allowed to do that. Use the computer.',
  unauthorized: 'This device was removed on the computer. Pair again.',
}
