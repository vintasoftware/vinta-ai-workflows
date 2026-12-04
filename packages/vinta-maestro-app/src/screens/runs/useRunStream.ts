/**
 * One run, watched live: the page's `useRun` (ui/src/useRun.ts) on react-query.
 *
 * - The snapshot is a query, keyed `['run', runId]` — the key the inbox reads it under, so the two
 *   share one cache entry. Node rows, waves, edges, pools and harness windows come from it.
 * - The run's socket (§10) carries events, folded by the page's own `applyFrame`
 *   (ui/src/projection.ts) so a phase's dot changes the moment its event lands. A frame also means
 *   something moved, so it re-reads everything under `['run', runId]` — the snapshot, an open
 *   phase's detail, the coordinator — at most once every two seconds.
 * - The socket opens at the snapshot's cursor once the first one is in, and reconnects from the
 *   last event it applied, backing off. While it is down the snapshot is polled every 5 s instead;
 *   a frame the schema refuses ends the socket for good and leaves the polling.
 * - A device token never gets terminal bytes (SPEC §25.3), and this screen opens no terminal: PTY
 *   frames are dropped unread.
 * - Only a running run is streamed. A paused or interrupted one is polled every 5 s until it is
 *   resumed from the computer; a settled one (done, failed, cancelled) every 30 s.
 *
 * Where the two sources disagree, the fresher wins: the snapshot when its cursor has caught up with
 * the fold's, the fold otherwise.
 */
import { useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { RunSnapshot } from '../../../../vinta-ai-maestro/src/daemon/schemas.ts'
import type { Stream } from '../../../../vinta-ai-maestro/ui/src/client.ts'
import { applyFrame, EMPTY_PROJECTION, type Projection } from '../../../../vinta-ai-maestro/ui/src/projection.ts'
import { useMaestro } from '@/api/maestro'
import { useDaemonQuery } from '@/api/query'

const POLL_MS = 5_000
const SETTLED_POLL_MS = 30_000
const FRAME_REFRESH_MS = 2_000
const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const

export type RunNode = RunSnapshot['nodes'][number]
export type RunStatus = RunSnapshot['run']['status']

export interface RunStream {
  readonly query: UseQueryResult<RunSnapshot>
  readonly snapshot: RunSnapshot | undefined
  /** The snapshot's nodes with the freshest status for each. */
  readonly nodes: readonly RunNode[]
  readonly status: RunStatus | null
  readonly projection: Projection
  /** The socket is open: changes arrive as they happen. */
  readonly live: boolean
}

const SETTLED: ReadonlySet<RunStatus> = new Set(['done', 'failed', 'cancelled'])

export function isSettledRun(status: RunStatus | null): boolean {
  return status !== null && SETTLED.has(status)
}

export function useRunStream(runId: string): RunStream {
  const { daemon, clients, status: connection } = useMaestro()
  const queryClient = useQueryClient()
  const [live, setLive] = useState(false)
  const [folded, setFolded] = useState<{ readonly runId: string; readonly projection: Projection }>({ runId, projection: EMPTY_PROJECTION })
  const projection = folded.runId === runId ? folded.projection : EMPTY_PROJECTION

  // The poll's pace follows the run's last known status: a settled run is read, not watched.
  const lastStatus = useRef<RunStatus | null>(null)
  const query = useDaemonQuery(['run', runId], (c) => c.runs.snapshot(runId), {
    refetchInterval: live ? false : isSettledRun(lastStatus.current) ? SETTLED_POLL_MS : POLL_MS,
  })
  const snapshot = query.data
  lastStatus.current = snapshot?.run.status ?? null

  // Read inside the socket's effect without making it re-open on every snapshot.
  const snapshotCursor = useRef<number | null>(null)
  snapshotCursor.current = snapshot?.cursor ?? null
  const foldCursor = useRef<{ runId: string; cursor: number }>({ runId, cursor: 0 })

  // Only a running run has a job to stream from; a paused or interrupted one is polled until it
  // is resumed from the computer.
  const watch = snapshot?.run.status === 'running' && connection === 'online' && clients !== null
  const daemonId = daemon?.id ?? 'none'

  useEffect(() => {
    if (!watch || clients === null) return
    let stopped = false
    let socket: Stream | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let refresh: ReturnType<typeof setTimeout> | null = null
    let attempts = 0
    // From the last event folded for this run, so the fold has no gap; else where the snapshot is.
    const own = foldCursor.current.runId === runId ? foldCursor.current.cursor : 0
    let cursor = own > 0 ? own : (snapshotCursor.current ?? 0)

    const reconnect = (): void => {
      const delay = RECONNECT_MS[Math.min(attempts, RECONNECT_MS.length - 1)]
      attempts += 1
      retry = setTimeout(open, delay)
    }

    const open = (): void => {
      retry = null
      try {
        socket = clients.runs.stream(runId, cursor, {
          onOpen: () => {
            if (stopped) return
            attempts = 0
            setLive(true)
          },
          onFrame: (frame) => {
            if (stopped) return
            cursor = Math.max(cursor, frame.cursor)
            foldCursor.current = { runId, cursor }
            setFolded((current) => ({ runId, projection: applyFrame(current.runId === runId ? current.projection : EMPTY_PROJECTION, frame) }))
            if (refresh === null) {
              refresh = setTimeout(() => {
                refresh = null
                void queryClient.invalidateQueries({ queryKey: [daemonId, 'run', runId] })
              }, FRAME_REFRESH_MS)
            }
          },
          onPty: () => {},
          onClose: (reason) => {
            if (stopped) return
            setLive(false)
            if (reason === 'invalid_frame') return
            reconnect()
          },
        })
      } catch {
        // No socket at all (a URL this runtime can't build): the snapshot poll carries the screen.
        setLive(false)
        reconnect()
      }
    }

    open()
    return () => {
      stopped = true
      if (retry !== null) clearTimeout(retry)
      if (refresh !== null) clearTimeout(refresh)
      socket?.close()
      setLive(false)
    }
  }, [watch, clients, runId, daemonId, queryClient])

  const fresh = snapshot !== undefined && snapshot.cursor >= projection.cursor
  const nodes = useMemo(
    () => (snapshot?.nodes ?? []).map((node) => (fresh ? node : { ...node, status: (projection.statuses.get(node.nodeId) ?? node.status) })),
    [snapshot, projection, fresh],
  )
  const status = snapshot === undefined ? null : fresh ? snapshot.run.status : (projection.runStatus ?? snapshot.run.status)

  return { query, snapshot, nodes, status, projection, live }
}
