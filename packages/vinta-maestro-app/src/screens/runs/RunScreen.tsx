/**
 * One run (/runs/[runId]): its status, what needs you, its phases by wave, and Pause and Stop. On a
 * tablet the runs list stays beside it, as the prototype's tablet run shows. See `RunDetail`.
 */
import { router, useLocalSearchParams } from 'expo-router'

import { Pane, Screen, SplitView, useLayout } from '@/ui/layout'

import { RunDetail } from './RunDetail'
import { RunsList, useRunsList } from './RunsList'

export default function RunScreen() {
  const { runId = '' } = useLocalSearchParams<{ runId: string }>()
  const { tablet } = useLayout()
  if (!tablet) return <RunDetail key={runId} runId={runId} layout="screen" titled />
  return <TabletRun runId={runId} />
}

function TabletRun({ runId }: { readonly runId: string }) {
  const query = useRunsList()
  return (
    <Screen scroll={false}>
      <SplitView
        list={
          <Pane onRefresh={() => query.refetch()}>
            <RunsList query={query} selected={runId} onSelect={(next) => next !== runId && router.replace({ pathname: '/runs/[runId]', params: { runId: next } })} />
          </Pane>
        }
        detail={<RunDetail key={runId} runId={runId} layout="pane" titled />}
      />
    </Screen>
  )
}
