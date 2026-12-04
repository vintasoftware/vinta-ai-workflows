/**
 * Needs you: what waits on a person on the daemon in front, what blocks a run first. Each row
 * opens the place to answer it. On a tablet the list stays on the left and a hint fills the right;
 * the item itself opens in its own tab's stack, where its context (the run, the feature) lives.
 */
import { router, Stack } from 'expo-router'
import { StyleSheet, View } from 'react-native'

import { useMaestro } from '@/api/maestro'
import { useAttention, type AttentionGroup, type AttentionItem } from '@/inbox/attention'
import { useTheme } from '@/theme'
import { Group, Row, SkeletonRows } from '@/ui/lists'
import { ago, EmptyState, ErrorState, Screen, SplitView, useNow } from '@/ui/layout'
import { Icon } from '@/ui/icon'
import { rootOptions } from '@/ui/stack'
import { Text } from '@/ui/text'

const GROUPS: readonly { readonly id: AttentionGroup; readonly title: string; readonly footer?: string }[] = [
  { id: 'blocking', title: 'Blocking a run', footer: 'A phase is parked until someone answers or retries it. No timer answers an agent’s question.' },
  { id: 'runs', title: 'Runs' },
  { id: 'features', title: 'Features' },
]

export default function InboxScreen() {
  const { daemon } = useMaestro()
  const { items, loading, error, refetch } = useAttention()
  const groups = GROUPS.map((group) => ({ ...group, items: items.filter((i) => i.group === group.id) })).filter((g) => g.items.length > 0)

  const list = (
    <Screen onRefresh={refetch} testID="inbox">
      <Stack.Screen options={rootOptions('Needs you')} />
      {daemon !== null && (
        <Text variant="footnote" color="muted" style={{ paddingHorizontal: 4 }}>
          {daemon.project} · newest first
        </Text>
      )}
      {loading && items.length === 0 ? (
        <SkeletonRows count={6} />
      ) : error && items.length === 0 ? (
        <ErrorState title="Couldn’t check the daemon" body="It didn’t answer. It may be asleep or off this network." onRetry={() => void refetch()} />
      ) : items.length === 0 ? (
        <EmptyState icon="check" title="Nothing needs you" body="Agents’ questions, failed phases, interviews and reviews land here. You’ll get a notification too, while the app is open." />
      ) : (
        <>
          {groups.map((group) => (
            <Group key={group.id} title={group.title} footer={group.footer}>
              {group.items.map((item) => (
                <ItemRow key={item.key} item={item} />
              ))}
            </Group>
          ))}
        </>
      )}
    </Screen>
  )

  return <SplitView list={list} placeholder={<Placeholder />} />
}

function ItemRow({ item }: { readonly item: AttentionItem }) {
  const { tones } = useTheme()
  const now = useNow()
  const tone = tones[item.tone]
  return (
    <Row
      leading={
        <View style={[styles.badge, { backgroundColor: tone.soft }]}>
          <Icon name={item.icon} size={18} color={tone.foreground} />
        </View>
      }
      title={item.title}
      subtitle={item.subtitle}
      trailing={<Text variant="footnote" color="muted">{ago(now - item.since)}</Text>}
      onPress={() => router.push(item.href)}
    />
  )
}

function Placeholder() {
  const { colors } = useTheme()
  return (
    <View style={styles.placeholder}>
      <Icon name="check" size={40} color={colors.mutedForeground} />
      <Text variant="body" color="muted" align="center">
        Pick something on the left to answer it.
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  badge: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
})
