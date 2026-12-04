/**
 * What the three onboarding screens share. They sit outside the tabs, in the root stack, which has
 * no header of its own, so each draws its title here: the brand on the first launch, a close
 * button on the modals.
 */
import { router } from 'expo-router'
import type { ReactNode } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { Brand } from '@/ui/brand'
import { IconButton } from '@/ui/controls'
import { useLayout } from '@/ui/layout'
import { Text } from '@/ui/text'

export function OnboardingHeader({ title, subtitle, brand = false, modal = false }: { readonly title: string; readonly subtitle?: string; readonly brand?: boolean; readonly modal?: boolean }) {
  const insets = useSafeAreaInsets()
  const { tablet } = useLayout()
  return (
    <View style={[styles.header, { paddingTop: modal && Platform.OS === 'ios' ? 16 : insets.top + 8 }, tablet && styles.centered]}>
      <View style={styles.bar}>
        {brand ? <Brand /> : <View />}
        {modal && <IconButton icon="close" label="Close" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} />}
      </View>
      <Text variant="largeTitle" accessibilityRole="header">
        {title}
      </Text>
      {subtitle !== undefined && (
        <Text variant="subhead" color="muted">
          {subtitle}
        </Text>
      )}
    </View>
  )
}

/** A centred column on a tablet, so a form doesn't stretch across 1000pt. */
export function Column({ children }: { readonly children: ReactNode }) {
  const { tablet } = useLayout()
  return <View style={[{ gap: 20 }, tablet && styles.centered]}>{children}</View>
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: 16, paddingBottom: 8, gap: 6 },
  bar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44 },
  centered: { width: '100%', maxWidth: 560, alignSelf: 'center' },
})
