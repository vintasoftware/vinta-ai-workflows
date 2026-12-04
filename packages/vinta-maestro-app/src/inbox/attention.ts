/**
 * What waits on a person, on the daemon in front: the Needs you inbox and the tab's badge.
 *
 * Derived here from the runs list, each live run's snapshot and the authoring index, because maestro
 * has no attention feed yet. `GET /api/attention` (the desktop evaluation's phase 2, SPEC §25.4)
 * replaces this when it lands. What blocks a run leads: an agent's question or a gate parks a phase
 * until someone answers, and no timer answers for them (SPEC §9.1).
 */
import { useQueries } from '@tanstack/react-query'
import type { Href } from 'expo-router'
import { useMemo } from 'react'

import type { AuthoringRecord } from '../../../vinta-ai-maestro/src/authoring/wire.ts'
import type { RunSnapshot, RunSummary } from '../../../vinta-ai-maestro/src/daemon/schemas.ts'
import { useMaestro } from '../api/maestro'
import { useDaemonQuery } from '../api/query'
import type { IconName } from '../ui/icon'
import type { Tone } from '../theme'

export type AttentionKind = 'question' | 'failed' | 'interrupted' | 'answers' | 'review' | 'feedback' | 'stalled'

export interface AttentionItem {
  /** Stable across polls, for notification de-duplication. */
  readonly key: string
  readonly kind: AttentionKind
  readonly title: string
  readonly subtitle: string
  /** Milliseconds since epoch, for ordering and "4 min". */
  readonly since: number
  readonly href: Href
  readonly tone: Tone
  readonly icon: IconName
  /** Blocks a run: sorts first. */
  readonly blocking: boolean
}

const POLL_MS = 10_000
const LIVE: ReadonlySet<RunSummary['status']> = new Set(['running', 'interrupted', 'paused'])

const SKILL_NOUN: Record<AuthoringRecord['skill'], string> = {
  'create-spec': 'Spec',
  'plan-architecture': 'Architecture',
  'plan-feature': 'Plan',
  'build-prototype': 'Prototype',
  'vinta-bootstrap-ai-tools': 'Project setup',
}

export function useAttention(): { readonly items: readonly AttentionItem[]; readonly loading: boolean; readonly error: boolean; readonly refetch: () => Promise<unknown> } {
  const { daemon, clients } = useMaestro()
  const runs = useDaemonQuery(['runs'], (c) => c.runs.runs(), { refetchInterval: POLL_MS })
  const authoring = useDaemonQuery(['authoring'], (c) => c.authoring.index(), { refetchInterval: POLL_MS })
  const live = (runs.data ?? []).filter((r) => LIVE.has(r.status))
  const snapshots = useQueries({
    queries: live.map((run) => ({
      queryKey: [daemon?.id ?? 'none', 'run', run.runId],
      enabled: clients !== null,
      refetchInterval: POLL_MS,
      queryFn: () => clients!.runs.snapshot(run.runId),
    })),
  })

  const snapshotData = snapshots.map((s) => s.data)
  const items = useMemo(() => {
    const out: AttentionItem[] = []
    for (const snapshot of snapshotData) if (snapshot !== undefined) out.push(...fromRun(snapshot))
    for (const run of runs.data ?? []) {
      if (run.status === 'interrupted') {
        out.push({
          key: `run:${run.runId}:interrupted`,
          kind: 'interrupted',
          title: `${run.workflowId} was interrupted`,
          subtitle: 'Resume it from the computer, or stop it',
          since: run.endedAt ?? run.startedAt,
          href: { pathname: '/runs/[runId]', params: { runId: run.runId } },
          tone: 'attention',
          icon: 'pause',
          blocking: true,
        })
      }
    }
    for (const session of authoring.data?.sessions ?? []) {
      const item = fromSession(session)
      if (item !== null) out.push(item)
    }
    return out.sort((a, b) => Number(b.blocking) - Number(a.blocking) || b.since - a.since)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(snapshotData.map((s) => s?.cursor)), runs.data, authoring.data])

  return {
    items,
    loading: runs.isPending || authoring.isPending,
    error: runs.isError && authoring.isError,
    refetch: () => Promise.all([runs.refetch(), authoring.refetch(), ...snapshots.map((s) => s.refetch())]),
  }
}

function fromRun(snapshot: RunSnapshot): AttentionItem[] {
  const out: AttentionItem[] = []
  for (const node of snapshot.nodes) {
    const href: Href = { pathname: '/runs/[runId]/nodes/[nodeId]', params: { runId: snapshot.run.runId, nodeId: node.nodeId } }
    if (node.status === 'awaiting_human') {
      out.push({
        key: `node:${snapshot.run.runId}:${node.nodeId}:awaiting`,
        kind: 'question',
        title: `${node.name} needs you`,
        subtitle: `${snapshot.run.workflowId} · wave ${node.wave}${node.step === null ? '' : ` · ${node.step}`}`,
        since: snapshot.run.startedAt,
        href,
        tone: 'attention',
        icon: 'question',
        blocking: true,
      })
    } else if (node.status === 'failed' && snapshot.run.status === 'running') {
      out.push({
        key: `node:${snapshot.run.runId}:${node.nodeId}:failed`,
        kind: 'failed',
        title: `${node.name} failed`,
        subtitle: `${snapshot.run.workflowId} · retry it or look at why`,
        since: snapshot.run.startedAt,
        href,
        tone: 'error',
        icon: 'gate',
        blocking: true,
      })
    }
  }
  return out
}

function fromSession(session: AuthoringRecord): AttentionItem | null {
  const noun = SKILL_NOUN[session.skill]
  const since = Date.parse(session.updated_at)
  const href: Href = { pathname: '/features/session/[id]', params: { id: session.id } }
  const label = firstLine(session.prompt)
  switch (session.status) {
    case 'awaiting_answers':
      return { key: `session:${session.id}:answers:${session.round ?? 0}`, kind: 'answers', title: `${label}: round ${session.round ?? ''} is ready`.replace(/ :/, ':'), subtitle: `${noun} interview · the agent is waiting for your answers`, since, href, tone: 'attention', icon: 'interview', blocking: false }
    case 'awaiting_review':
      return { key: `session:${session.id}:review`, kind: 'review', title: `${noun} ready for review`, subtitle: label, since, href, tone: 'attention', icon: 'review', blocking: false }
    case 'awaiting_feedback':
      return { key: `session:${session.id}:feedback:${session.delivered}`, kind: 'feedback', title: `${noun} is waiting for feedback`, subtitle: label, since, href, tone: 'attention', icon: 'prototype', blocking: false }
    case 'stalled':
    case 'interrupted':
      return { key: `session:${session.id}:${session.status}`, kind: 'stalled', title: `${noun} ${session.status === 'stalled' ? 'stalled' : 'was interrupted'}`, subtitle: label, since, href, tone: 'wait', icon: 'hourglass', blocking: false }
    default:
      return null
  }
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0)?.trim() ?? 'Untitled feature'
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}
