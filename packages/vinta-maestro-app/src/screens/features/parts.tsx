/**
 * Pieces the Features screens share: the authoring reads, the features list with each feature's
 * pipeline, and a text field.
 */
import { router } from 'expo-router'
import { StyleSheet, TextInput, View, type TextInputProps } from 'react-native'

import { useDaemonQuery } from '../../api/query'
import { useTheme } from '../../theme'
import { Badge, ToneDot } from '../../ui/controls'
import { Icon } from '../../ui/icon'
import { EmptyState, ErrorState, ago, useNow } from '../../ui/layout'
import { Group, Row, SkeletonRows } from '../../ui/lists'
import { Text } from '../../ui/text'
import {
  FINAL,
  STAGES,
  STAGE_ICON,
  STAGE_LABEL,
  STAGE_OF,
  STATUS,
  destinationOf,
  featuresOf,
  waitsOnScreen,
  refusalText,
  sessionHref,
  titleOf,
  waitingFor,
  type Feature,
} from './model'

const INDEX_POLL_MS = 5_000

export const useAuthoringIndex = () => useDaemonQuery(['authoring'], (c) => c.authoring.index(), { refetchInterval: INDEX_POLL_MS })

/** A bordered text input in the theme's colours, at least 44 pt tall. */
export function Field({ label, style, multiline, ...props }: TextInputProps & { readonly label: string }) {
  const { colors, radius } = useTheme()
  return (
    <TextInput
      {...props}
      multiline={multiline}
      accessibilityLabel={label}
      placeholderTextColor={colors.mutedForeground}
      style={[
        styles.field,
        { borderColor: colors.border, backgroundColor: props.editable === false ? colors.muted : colors.card, color: colors.foreground, borderRadius: radius + 2 },
        multiline === true && { minHeight: 88, textAlignVertical: 'top' },
        style,
      ]}
    />
  )
}

/** The feature's stages, spec → prototype → architecture → plan, each with its latest session's tone. */
export function Pipeline({ feature }: { readonly feature: Feature }) {
  const { tones } = useTheme()
  return (
    <View style={styles.pipeline}>
      {STAGES.map((stage, i) => {
        const session = feature.stages[stage]
        return (
          <View key={stage} style={[styles.stage, session === undefined && { opacity: 0.4 }]}>
            {i > 0 && (
              <Text variant="caption" color="muted" importantForAccessibility="no">
                ›
              </Text>
            )}
            {session === undefined ? <View style={[styles.hollow, { borderColor: tones.idle.strong }]} /> : <ToneDot tone={STATUS[session.status].tone} size={8} />}
            <Text variant="caption" color={session === undefined ? 'muted' : 'foreground'}>
              {STAGE_LABEL[stage]}
            </Text>
          </View>
        )
      })}
    </View>
  )
}

/** Where tapping a feature goes on a phone: what waits on the person, else the conversation. */
export function openFeature(feature: Feature): void {
  const destination = waitsOnScreen(feature.focus) ? destinationOf(feature.focus) : null
  router.push(destination?.href ?? sessionHref(feature.focus.id))
}

/**
 * Every feature on the daemon in front, what waits on the person first. Content only: the screen
 * around it scrolls. `selected` is a session id; a feature holding it is highlighted.
 */
export function FeaturesList({ selected, onOpen }: { readonly selected?: string | null; readonly onOpen: (feature: Feature) => void }) {
  const index = useAuthoringIndex()
  const now = useNow()
  if (index.isPending) return <SkeletonRows count={5} />
  if (index.isError && index.data === undefined) {
    return <ErrorState title="Couldn’t list the features" body={refusalText(index.error)} onRetry={() => void index.refetch()} />
  }
  const features = featuresOf(index.data.sessions)
  if (features.length === 0) {
    return (
      <EmptyState
        icon="features"
        title="No features in progress"
        body={
          index.data.skills['create-spec']
            ? 'Start one from maestro’s New feature page on the computer. Its interview, reviews and prototype come here when they need you.'
            : `This project has no create-spec skill yet. Set it up on the computer: ${index.data.bootstrap}`
        }
      />
    )
  }
  const waiting = features.filter((f) => f.waiting)
  const going = features.filter((f) => !f.waiting && f.sessions.some((s) => !FINAL.has(s.status)))
  const finished = features.filter((f) => !waiting.includes(f) && !going.includes(f))
  const row = (feature: Feature) => {
    const { focus } = feature
    const status = STATUS[focus.status]
    const title = titleOf(feature.root)
    const reached = STAGES.filter((stage) => feature.stages[stage] !== undefined)
      .map((stage) => `${STAGE_LABEL[stage]} ${STATUS[(feature.stages[stage] as typeof focus).status].label}`)
      .join(', ')
    return (
      <Row
        key={feature.root.id}
        selected={selected != null && feature.sessions.some((s) => s.id === selected)}
        onPress={() => onOpen(feature)}
        accessibilityLabel={`${title}. ${feature.waiting ? waitingFor(focus) : status.label}. ${reached}. Updated ${ago(now - feature.updated)} ago.`}
        leading={<Icon name={STAGE_ICON[STAGE_OF[focus.skill]]} size={22} />}
        title={title}
        subtitle={
          <View style={{ gap: 4 }}>
            <Text variant="footnote" color="muted" numberOfLines={1}>
              {feature.waiting ? waitingFor(focus) : `${focus.harness} · ${focus.model} · ${ago(now - feature.updated)}`}
            </Text>
            <Pipeline feature={feature} />
          </View>
        }
        trailing={<Badge tone={status.tone} label={status.label} />}
      />
    )
  }
  return (
    <View style={{ gap: 20 }}>
      {waiting.length > 0 && <Group title="Waiting for you">{waiting.map(row)}</Group>}
      {going.length > 0 && <Group title="In progress">{going.map(row)}</Group>}
      {finished.length > 0 && <Group title="Finished">{finished.map(row)}</Group>}
    </View>
  )
}

const styles = StyleSheet.create({
  field: { minHeight: 44, borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  pipeline: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 6, rowGap: 2 },
  stage: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  hollow: { width: 8, height: 8, borderRadius: 4, borderWidth: 1 },
})
