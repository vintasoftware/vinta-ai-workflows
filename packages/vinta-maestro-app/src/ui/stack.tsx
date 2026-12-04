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
    // Android's title sits at the leading edge, so the wordmark goes to the trailing one.
    ...(Platform.OS === 'ios' ? { headerLeft: () => <Brand /> } : { headerRight: () => <Brand /> }),
  } as const
}
