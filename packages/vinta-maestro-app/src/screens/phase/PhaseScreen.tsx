/**
 * One phase (/runs/[runId]/nodes/[nodeId]): its status, what it asks, its gates, steering and its
 * transcript — see `PhaseDetail`. On a tablet the run's phases stay on the left, wave by wave, and
 * picking another one swaps the detail in place.
 *
 * The run is watched once here (`useRunStream`) and shared by both sides, so a tablet opens one
 * socket for the run, not two.
 */
import { router, useLocalSearchParams } from 'expo-router'
import { View } from 'react-native'

import { runLabel, runTone } from '@/api/status'
import { Badge } from '@/ui/controls'
import { Pane, Screen, SplitView, useLayout, useNow } from '@/ui/layout'
import { SkeletonRows } from '@/ui/lists'
import { Text } from '@/ui/text'

import { RunPhases } from '../runs/RunDetail'
import { displayName } from '../runs/shared'
import { useRunStream, type RunStream } from '../runs/useRunStream'
import { PhaseDetail } from './PhaseDetail'

export default function PhaseScreen() {
  const { runId = '', nodeId = '' } = useLocalSearchParams<{ runId: string; nodeId: string }>()
  const { tablet } = useLayout()
  const stream = useRunStream(runId)
  const detail = <PhaseDetail key={`${runId}:${nodeId}`} runId={runId} nodeId={nodeId} stream={stream} layout={tablet ? 'pane' : 'screen'} />
  if (!tablet) return detail
  return (
    <Screen scroll={false}>
      <SplitView list={<PhasesPane runId={runId} nodeId={nodeId} stream={stream} />} detail={detail} />
    </Screen>
  )
}

function PhasesPane({ runId, nodeId, stream }: { readonly runId: string; readonly nodeId: string; readonly stream: RunStream }) {
  const now = useNow(5_000)
  const { snapshot, status } = stream
  return (
    <Pane onRefresh={() => stream.query.refetch()}>
      {snapshot === undefined ? (
        <SkeletonRows count={6} />
      ) : (
        <>
          <View style={{ gap: 6 }}>
            <Text variant="title3" accessibilityRole="header">
              {displayName(snapshot.run.workflowId)}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              {status !== null && <Badge tone={runTone(status)} label={runLabel(status)} />}
              <Text variant="footnote" color="muted">
                {stream.nodes.length} phases · {new Set(stream.nodes.map((n) => n.wave)).size} waves
              </Text>
            </View>
          </View>
          <RunPhases
            snapshot={snapshot}
            nodes={stream.nodes}
            projection={stream.projection}
            now={now}
            selected={nodeId}
            onOpen={(next) => next !== nodeId && router.replace({ pathname: '/runs/[runId]/nodes/[nodeId]', params: { runId, nodeId: next } })}
          />
        </>
      )}
    </Pane>
  )
}
