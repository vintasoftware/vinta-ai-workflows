/**
 * One authoring session (`/features/session/[id]`): its status, conversation and composer, and
 * the buttons into its round, spec, prototype or review. On a tablet the features list stays on
 * the left.
 */
import { router, useLocalSearchParams } from 'expo-router'

import { Pane, Screen, SplitView, useLayout } from '@/ui/layout'

import { SessionDetail } from './SessionDetail'
import { FeaturesList, useAuthoringIndex } from './parts'
import { sessionHref } from './model'

export default function SessionScreen() {
  const { id = '' } = useLocalSearchParams<{ id: string }>()
  const { tablet } = useLayout()
  const index = useAuthoringIndex()
  if (!tablet) {
    return (
      <Screen scroll={false}>
        <SessionDetail key={id} id={id} titled />
      </Screen>
    )
  }
  return (
    <Screen scroll={false}>
      <SplitView
        list={
          <Pane onRefresh={index.refetch}>
            <FeaturesList selected={id} onOpen={(feature) => router.replace(sessionHref(feature.focus.id))} />
          </Pane>
        }
        detail={<SessionDetail key={id} id={id} titled />}
      />
    </Screen>
  )
}
