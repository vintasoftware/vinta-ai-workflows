/**
 * Runs (/runs): every run on the daemon in front, live ones first, with status, progress and how
 * long each has been going. A phone opens a run as its own screen; a tablet keeps the list on the
 * left and shows the chosen run beside it.
 */
import { router, Stack } from 'expo-router'
import { useState } from 'react'

import { Pane, Screen, SplitView, useLayout } from '@/ui/layout'
import { rootOptions } from '@/ui/stack'
import { Text } from '@/ui/text'

import { RunDetail } from './RunDetail'
import { RunsList, useRunsList } from './RunsList'

export default function RunsScreen() {
  const { tablet } = useLayout()
  const query = useRunsList()
  const [selected, setSelected] = useState<string | null>(null)
  const refresh = () => query.refetch()

  if (!tablet) {
    return (
      <Screen onRefresh={refresh}>
        <Stack.Screen options={rootOptions('Runs')} />
        <RunsList query={query} onSelect={(runId) => router.push({ pathname: '/runs/[runId]', params: { runId } })} />
      </Screen>
    )
  }
  return (
    <Screen scroll={false}>
      <Stack.Screen options={rootOptions('Runs')} />
      <SplitView
        list={
          <Pane onRefresh={refresh}>
            <RunsList query={query} selected={selected} onSelect={setSelected} />
          </Pane>
        }
        detail={selected === null ? undefined : <RunDetail key={selected} runId={selected} layout="pane" titled={false} />}
        placeholder={
          <Text variant="subhead" color="muted" align="center">
            Pick a run to watch its phases.
          </Text>
        }
      />
    </Screen>
  )
}
