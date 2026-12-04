import { NativeTabs } from 'expo-router/native-tabs'

import { useAttention } from '@/inbox/attention'
import { useTheme } from '@/theme'

/**
 * The four sections. Native tabs: a bottom bar on a phone, in the thumb's reach; on an iPad the
 * system's own tab bar, which iPadOS can turn into a sidebar. The Needs you badge counts what is
 * waiting on a person on the daemon in front.
 */
export default function TabsLayout() {
  const { colors } = useTheme()
  const { items } = useAttention()
  return (
    <NativeTabs tintColor={colors.primary}>
      <NativeTabs.Trigger name="inbox">
        <NativeTabs.Trigger.Icon sf="bell" md="notifications" />
        <NativeTabs.Trigger.Label>Needs you</NativeTabs.Trigger.Label>
        {items.length > 0 && <NativeTabs.Trigger.Badge>{String(items.length)}</NativeTabs.Trigger.Badge>}
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="runs">
        <NativeTabs.Trigger.Icon sf="play.circle" md="play_circle" />
        <NativeTabs.Trigger.Label>Runs</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="features">
        <NativeTabs.Trigger.Icon sf="doc.text" md="description" />
        <NativeTabs.Trigger.Label>Features</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
      <NativeTabs.Trigger name="daemons">
        <NativeTabs.Trigger.Icon sf="server.rack" md="dns" />
        <NativeTabs.Trigger.Label>Daemons</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  )
}
