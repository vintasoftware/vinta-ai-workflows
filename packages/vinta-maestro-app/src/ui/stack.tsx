/**
 * A tab's navigation stack, and the header every section's root screen shares: a large title
 * (iOS) with the wordmark at the leading edge, as the web page's top bar carries it.
 */
import { Stack } from 'expo-router'
import { Platform } from 'react-native'

import { useTheme } from '../theme'
import { Brand } from './brand'

export function TabStack() {
  const { colors } = useTheme()
  return (
    <Stack
      screenOptions={{
        headerTintColor: colors.primary,
        headerTitleStyle: { color: colors.foreground },
        headerLargeTitleStyle: { color: colors.foreground },
        headerShadowVisible: false,
        headerBackButtonDisplayMode: 'minimal',
        contentStyle: { backgroundColor: colors.background },
        headerStyle: { backgroundColor: colors.background },
      }}
    />
  )
}

/** Options for a section's root screen. */
export function rootOptions(title: string) {
  return {
    title,
    headerLargeTitle: Platform.OS === 'ios',
    headerLargeTitleShadowVisible: false,
    // The wordmark is a signature, not a control. On iOS 26 a header item sits on a Liquid Glass
    // capsule like a button unless it says otherwise, so it goes in as a custom item with that
    // background hidden. Android's title sits at the leading edge, so there the wordmark goes to the
    // trailing one, where a header view has no background of its own.
    ...(Platform.OS === 'ios'
      ? { unstable_headerLeftItems: () => [{ type: 'custom' as const, element: <Brand />, hidesSharedBackground: true }] }
      : { headerRight: () => <Brand /> }),
  } as const
}
