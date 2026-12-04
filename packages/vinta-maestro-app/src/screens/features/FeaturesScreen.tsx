/**
 * Features (`/features`): the daemon's authoring sessions grouped into features, each with its
 * pipeline (spec → prototype → architecture → plan) and status, the ones waiting on the person
 * first. Starting a feature stays on the computer's New feature page. On a phone a tap opens what
 * the feature waits on, else its conversation; on a tablet the session shows beside the list.
 */
import { Stack } from 'expo-router'
import { useState } from 'react'

import { Pane, Screen, SplitView, useLayout } from '@/ui/layout'
import { rootOptions } from '@/ui/stack'
import { Text } from '@/ui/text'

import { SessionDetail } from './SessionDetail'
import { FeaturesList, openFeature, useAuthoringIndex } from './parts'

export default function FeaturesScreen() {
  const { tablet } = useLayout()
  const index = useAuthoringIndex()
  const [selected, setSelected] = useState<string | null>(null)

  if (!tablet) {
    return (
      <Screen onRefresh={index.refetch}>
        <Stack.Screen options={rootOptions('Features')} />
        <FeaturesList onOpen={openFeature} />
      </Screen>
    )
  }
  return (
    <Screen scroll={false}>
      <Stack.Screen options={rootOptions('Features')} />
      <SplitView
        list={
          <Pane onRefresh={index.refetch}>
            <FeaturesList selected={selected} onOpen={(feature) => setSelected(feature.focus.id)} />
          </Pane>
        }
        detail={selected === null ? undefined : <SessionDetail key={selected} id={selected} />}
        placeholder={
          <Text variant="subhead" color="muted" align="center">
            Pick a feature to answer, review or talk to its agent.
          </Text>
        }
      />
    </Screen>
  )
}
