/**
 * The runs on record, live ones first: the list half of the Runs screen, also shown beside a run
 * on a tablet. A live run's row carries its progress and what needs you, read from its snapshot
 * (the cache entry the inbox and the run screen share); an ended run is a status and a time.
 */
import type { UseQueryResult } from '@tanstack/react-query'
import { View } from 'react-native'

import type { RunSummary } from '../../../../vinta-ai-maestro/src/daemon/schemas.ts'
import { useDaemonQuery } from '@/api/query'
import { runLabel, runTone } from '@/api/status'
import { Badge, ToneDot } from '@/ui/controls'
import { EmptyState, ErrorState, elapsed, useNow } from '@/ui/layout'
import { Group, Row, SkeletonRows } from '@/ui/lists'
import { Text } from '@/ui/text'
import { ProgressBar } from '@/ui/feedback'

import { agoText, displayName, readFailure } from './shared'

const POLL_MS = 5_000
const SNAPSHOT_POLL_MS = 10_000
const LIVE: ReadonlySet<RunSummary['status']> = new Set(['running', 'paused', 'interrupted'])
const ORDER: Readonly<Record<RunSummary['status'], number>> = { running: 0, interrupted: 1, paused: 2, failed: 3, done: 3, cancelled: 3 }

export function useRunsList(): UseQueryResult<readonly RunSummary[]> {
  return useDaemonQuery(['runs'], (c) => c.runs.runs(), { refetchInterval: POLL_MS })
}

export function RunsList({ query, selected, onSelect }: { readonly query: UseQueryResult<readonly RunSummary[]>; readonly selected?: string | null; readonly onSelect: (runId: string) => void }) {
  const now = useNow(1_000)
  if (query.data === undefined) {
    if (query.isError) {
      return <ErrorState title="Couldn’t load runs" body={readFailure(query.error)} onRetry={() => void query.refetch()} />
    }
    return <SkeletonRows count={4} />
  }
  if (query.data.length === 0) {
    return <EmptyState icon="play" title="No runs yet" body="Start a run from an approved plan on maestro’s page on your computer. It shows up here as soon as it starts." />
  }
  const runs = [...query.data].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.startedAt - a.startedAt)
  const live = runs.filter((r) => LIVE.has(r.status))
  const past = runs.filter((r) => !LIVE.has(r.status))
  return (
    <View style={{ gap: 20 }}>
      {live.length > 0 && (
        <Group title="Live">
          {live.map((run) => (
            <LiveRow key={run.runId} run={run} now={now} selected={run.runId === selected} onPress={() => onSelect(run.runId)} />
          ))}
        </Group>
      )}
      {past.length > 0 && (
        <Group title="Earlier">
          {past.map((run) => (
            <Row
              key={run.runId}
              selected={run.runId === selected}
              onPress={() => onSelect(run.runId)}
              leading={<ToneDot tone={runTone(run.status)} />}
              title={displayName(run.workflowId)}
              subtitle={`${elapsed((run.endedAt ?? now) - run.startedAt)} · ${run.endedAt === null ? 'started' : 'ended'} ${agoText(now - (run.endedAt ?? run.startedAt))}`}
              trailing={<Badge tone={runTone(run.status)} label={runLabel(run.status)} />}
              accessibilityLabel={`${displayName(run.workflowId)}, ${runLabel(run.status)}`}
            />
          ))}
        </Group>
      )}
    </View>
  )
}

function LiveRow({ run, now, selected, onPress }: { readonly run: RunSummary; readonly now: number; readonly selected: boolean; readonly onPress: () => void }) {
  const snapshot = useDaemonQuery(['run', run.runId], (c) => c.runs.snapshot(run.runId), { refetchInterval: SNAPSHOT_POLL_MS })
  const nodes = snapshot.data?.nodes ?? []
  const done = nodes.filter((n) => n.status === 'done').length
  const needsYou = nodes.filter((n) => n.status === 'awaiting_human').length
  const failed = nodes.filter((n) => n.status === 'failed').length
  const name = displayName(run.workflowId)
  const tone = runTone(run.status)
  const progress = nodes.length === 0 ? null : `${done}/${nodes.length} phases`
  return (
    <Row
      selected={selected}
      onPress={onPress}
      leading={<ToneDot tone={tone} pulse={run.status === 'running'} />}
      title={name}
      subtitle={
        <View style={{ gap: 6, paddingTop: 4 }}>
          {nodes.length > 0 && <ProgressBar value={done / nodes.length} tone={tone} label={`${done} of ${nodes.length} phases done`} />}
          <Text variant="footnote" color="muted" numberOfLines={1}>
            {[progress, elapsed(now - run.startedAt), run.status === 'running' ? null : runLabel(run.status)].filter(Boolean).join(' · ')}
          </Text>
        </View>
      }
      trailing={
        needsYou > 0 ? (
          <Badge tone="attention" label={`${needsYou} need${needsYou === 1 ? 's' : ''} you`} />
        ) : failed > 0 ? (
          <Badge tone="error" label={`${failed} failed`} />
        ) : run.status !== 'running' ? (
          <Badge tone={tone} label={runLabel(run.status)} />
        ) : undefined
      }
      accessibilityLabel={`${name}, ${runLabel(run.status)}${progress === null ? '' : `, ${progress} done`}${needsYou > 0 ? `, ${needsYou} need you` : ''}`}
    />
  )
}
