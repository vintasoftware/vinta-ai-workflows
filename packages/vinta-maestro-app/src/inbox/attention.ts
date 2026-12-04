/**
 * What waits on a person, on the daemon in front: the Needs you inbox and the tab's badge.
 *
 * maestro decides what that is, once, for every surface (SPEC §9.1): the app reads
 * `GET /api/attention` and only labels it. The feed is content-free (kinds, ids, a fixed reason), so
 * the names an item shows here (a workflow, a phase, a feature's first line) and its `detail` (the
 * question an agent asked, why a session stopped) come from the reads the other screens already
 * make, with the device token. An item whose labels have not arrived yet shows its ids, and says so
 * with `labelled`, so the notifier can wait for them.
 *
 * The app polls the snapshot: React Native has no `EventSource` for `/api/attention/events`. The
 * snapshot lists what is open, never a finished run (the stream announces that once, SPEC §10), so a
 * run finishing is not something the app can tell about.
 */
import { useQueries } from '@tanstack/react-query'
import type { Href } from 'expo-router'
import { useMemo } from 'react'

import type { AttentionKind, AttentionReason, AttentionScope } from '../../../vinta-ai-maestro/src/attention/attention.ts'
import type { AuthoringRecord } from '../../../vinta-ai-maestro/src/authoring/wire.ts'
import type { HumanQuestion, NodeDetail, RunSnapshot, RunSummary } from '../../../vinta-ai-maestro/src/daemon/schemas.ts'
import type { AttentionEntry } from '../api/attention'
import { useMaestro } from '../api/maestro'
import { useDaemonQuery } from '../api/query'
import { titleOf } from '../screens/features/model'
import type { Tone } from '../theme'
import type { IconName } from '../ui/icon'

export type { AttentionKind }

/** Where the inbox lists an item. */
export type AttentionGroup = 'blocking' | 'runs' | 'features'

export interface AttentionItem {
  /** maestro's key: stable across polls and daemon restarts, for notification de-duplication. */
  readonly key: string
  readonly kind: AttentionKind
  readonly reason: AttentionReason
  readonly scope: AttentionScope
  readonly title: string
  readonly subtitle: string
  /**
   * What to do, in the words of whoever is asking: a waiting phase's question, or a stalled or
   * failed session's one-line reason. Null when there is none, or it has not been read yet.
   */
  readonly detail: string | null
  /** The reads the labels come from have answered. */
  readonly labelled: boolean
  /** Milliseconds since epoch, for ordering and "4 min". */
  readonly since: number
  readonly href: Href
  readonly tone: Tone
  readonly icon: IconName
  readonly group: AttentionGroup
}

const POLL_MS = 5_000
const LABEL_POLL_MS = 10_000

const SKILL_NOUN: Record<AuthoringRecord['skill'], string> = {
  'create-spec': 'Spec',
  'plan-architecture': 'Architecture',
  'plan-feature': 'Plan',
  'build-prototype': 'Prototype',
  'vinta-bootstrap-ai-tools': 'Project setup',
}

const GROUP_ORDER: Readonly<Record<AttentionGroup, number>> = { blocking: 0, runs: 1, features: 2 }

interface Labels {
  readonly runs: ReadonlyMap<string, RunSummary>
  readonly snapshots: ReadonlyMap<string, RunSnapshot>
  readonly sessions: ReadonlyMap<string, AuthoringRecord>
  /** Keyed `<runId>/<nodeId>`, for the phases with a question waiting. */
  readonly nodes: ReadonlyMap<string, NodeDetail>
}

const nodeKey = (runId: string, nodeId: string): string => `${runId}/${nodeId}`

export function useAttention(): { readonly items: readonly AttentionItem[]; readonly loading: boolean; readonly error: boolean; readonly refetch: () => Promise<unknown> } {
  const { daemon, clients } = useMaestro()
  const attention = useDaemonQuery(['attention'], (c) => c.attention.snapshot(), { refetchInterval: POLL_MS })
  const entries = useMemo(() => (attention.data ?? []).filter((e) => e.open), [attention.data])

  const wantsRuns = entries.some((e) => e.scope.runId !== undefined)
  const wantsSessions = entries.some((e) => e.scope.authoringId !== undefined)
  const runs = useDaemonQuery(['runs'], (c) => c.runs.runs(), { refetchInterval: LABEL_POLL_MS, enabled: wantsRuns })
  const authoring = useDaemonQuery(['authoring'], (c) => c.authoring.index(), { refetchInterval: LABEL_POLL_MS, enabled: wantsSessions })
  // Phase names live in the run's snapshot: read it only for runs with a phase waiting, under the
  // key the run screen reads it with, so the two share one cache entry.
  const phaseRuns = [...new Set(entries.flatMap((e) => (e.scope.runId !== undefined && e.scope.nodeId !== undefined ? [e.scope.runId] : [])))]
  const snapshots = useQueries({
    queries: phaseRuns.map((runId) => ({
      queryKey: [daemon?.id ?? 'none', 'run', runId],
      enabled: clients !== null,
      refetchInterval: LABEL_POLL_MS,
      queryFn: () => clients!.runs.snapshot(runId),
    })),
  })

  // The question itself is in the phase's detail, read under the phase screen's key.
  const asking = entries.flatMap((e) => (e.kind === 'question' && e.scope.runId !== undefined && e.scope.nodeId !== undefined ? [{ runId: e.scope.runId, nodeId: e.scope.nodeId }] : []))
  const details = useQueries({
    queries: asking.map(({ runId, nodeId }) => ({
      queryKey: [daemon?.id ?? 'none', 'run', runId, 'node', nodeId],
      enabled: clients !== null,
      refetchInterval: LABEL_POLL_MS,
      queryFn: () => clients!.runs.node(runId, nodeId),
    })),
  })

  const snapshotData = snapshots.map((s) => s.data)
  const detailData = details.map((d) => d.data)
  const items = useMemo(() => {
    const labels: Labels = {
      runs: new Map((runs.data ?? []).map((r) => [r.runId, r])),
      snapshots: new Map(snapshotData.flatMap((s) => (s === undefined ? [] : [[s.run.runId, s] as const]))),
      sessions: new Map((authoring.data?.sessions ?? []).map((s) => [s.id, s])),
      nodes: new Map(asking.flatMap(({ runId, nodeId }, i) => (detailData[i] === undefined ? [] : [[nodeKey(runId, nodeId), detailData[i]] as const]))),
    }
    return entries.map((entry) => label(entry, labels)).sort((a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group] || b.since - a.since)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, runs.data, authoring.data, JSON.stringify(snapshotData.map((s) => s?.cursor)), JSON.stringify(detailData.map((d) => d?.question ?? null))])

  return {
    items,
    loading: attention.isPending,
    error: attention.isError,
    refetch: () => Promise.all([attention.refetch(), runs.refetch(), authoring.refetch(), ...snapshots.map((s) => s.refetch()), ...details.map((d) => d.refetch())]),
  }
}

function label(entry: AttentionEntry, labels: Labels): AttentionItem {
  const { runId, nodeId, authoringId } = entry.scope
  const base = { key: entry.key, kind: entry.kind, reason: entry.reason, scope: entry.scope, since: entry.since }
  const look = LOOK[entry.kind]

  if (authoringId !== undefined) {
    const session = labels.sessions.get(authoringId)
    const noun = session === undefined ? 'Session' : SKILL_NOUN[session.skill]
    const name = session === undefined ? authoringId : titleOf(session)
    const href: Href = { pathname: '/features/session/[id]', params: { id: authoringId } }
    const title =
      entry.kind === 'interview'
        ? session?.round == null
          ? `${name}: a round is ready`
          : `${name}: round ${session.round} is ready`
        : entry.kind === 'review'
          ? session?.status === 'awaiting_feedback'
            ? `${noun} is waiting for feedback`
            : `${noun} ready for review`
          : entry.kind === 'failed'
            ? `${noun} failed`
            : `${noun} stalled`
    const detail = (entry.kind === 'stalled' || entry.kind === 'failed') && session?.reason != null && session.reason.trim() !== '' ? firstLine(session.reason) : null
    const subtitle = entry.kind === 'interview' ? `${noun} interview · the agent is waiting for your answers` : detail === null ? name : `${name} · ${detail}`
    return { ...base, ...look, icon: session?.status === 'awaiting_feedback' ? 'prototype' : look.icon, title, subtitle, detail, labelled: session !== undefined, href, group: 'features' }
  }

  const run = runId === undefined ? undefined : labels.runs.get(runId)
  const workflow = run?.workflowId ?? runId ?? 'A run'
  if (runId !== undefined && nodeId !== undefined) {
    const node = labels.snapshots.get(runId)?.nodes.find((n) => n.nodeId === nodeId)
    const phase = node?.name ?? nodeId
    const href: Href = { pathname: '/runs/[runId]/nodes/[nodeId]', params: { runId, nodeId } }
    const title = entry.kind === 'failed' ? `${phase} failed` : `${phase} needs you`
    const asked = entry.kind === 'question' ? labels.nodes.get(nodeKey(runId, nodeId)) : undefined
    const detail = asked?.question == null ? null : questionText(asked.question)
    const what =
      detail ?? (entry.reason === 'question waiting' ? 'an agent asked a question' : entry.kind === 'failed' ? 'retry it or look at why' : 'waiting for you')
    const labelled = run !== undefined && node !== undefined && (entry.kind !== 'question' || asked !== undefined)
    return { ...base, ...look, icon: entry.kind === 'failed' ? 'gate' : look.icon, title, subtitle: `${workflow} · ${what}`, detail, labelled, href, group: 'blocking' }
  }

  const href: Href = runId === undefined ? '/runs' : { pathname: '/runs/[runId]', params: { runId } }
  const title = entry.kind === 'capacity' ? `${workflow} is waiting on capacity` : entry.kind === 'failed' ? `${workflow} failed` : `${workflow}: ${entry.reason}`
  const subtitle = entry.kind === 'capacity' ? 'Phases resume when the harness has room' : runId ?? ''
  return { ...base, ...look, title, subtitle, detail: null, labelled: run !== undefined, href, group: 'runs' }
}

/** An agent's own question when the transcript gave it, else the pipeline's sentence. */
function questionText(question: HumanQuestion): string {
  const asked = question.ask?.questions ?? []
  const first = asked[0]
  if (first === undefined) return firstLine(question.question)
  const more = asked.length - 1
  return more > 0 ? `${firstLine(first.question)} (+${more} more)` : firstLine(first.question)
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0)?.trim() ?? ''
  return line.length > 160 ? `${line.slice(0, 159)}…` : line
}

const LOOK: Readonly<Record<AttentionKind, { readonly tone: Tone; readonly icon: IconName }>> = {
  question: { tone: 'attention', icon: 'question' },
  interview: { tone: 'attention', icon: 'interview' },
  review: { tone: 'attention', icon: 'review' },
  failed: { tone: 'error', icon: 'error' },
  finished: { tone: 'ok', icon: 'check' },
  capacity: { tone: 'wait', icon: 'hourglass' },
  stalled: { tone: 'wait', icon: 'hourglass' },
}
