/**
 * Telling the person how things stand: a tinted notice (a stall's reason, a refused write, a
 * permission to grant) and a progress bar.
 */
import { Fragment, isValidElement, type ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import { useTheme, type Tone } from '../theme'
import { Icon, type IconName } from './icon'
import { Text } from './text'

/**
 * A tinted box in a tone. Text children, and a fragment of text and inline `Code`, are set in the
 * tone's colour; any other element is placed as it is.
 */
export function Notice({ tone, icon, title, children, action }: { readonly tone: Tone; readonly icon: IconName; readonly title: string; readonly children?: ReactNode; readonly action?: ReactNode }) {
  const { tones, radius } = useTheme()
  const palette = tones[tone]
  return (
    <View accessibilityRole={tone === 'error' ? 'alert' : undefined} style={[styles.notice, { backgroundColor: palette.soft, borderRadius: radius + 4 }]}>
      <Icon name={icon} size={18} color={palette.foreground} />
      <View style={styles.noticeBody}>
        <Text variant="subhead" weight="600" style={{ color: palette.foreground }}>
          {title}
        </Text>
        {children !== undefined && children !== null && (!isValidElement(children) || children.type === Fragment) ? (
          <Text variant="footnote" style={{ color: palette.foreground }}>
            {children}
          </Text>
        ) : (
          children
        )}
        {action}
      </View>
    </View>
  )
}

/** A thin bar for "3 of 8 phases done". */
export function ProgressBar({ value, tone = 'active', height = 6, label }: { readonly value: number; readonly tone?: Tone; readonly height?: number; readonly label?: string }) {
  const { colors, tones } = useTheme()
  const share = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(share * 100) }}
      style={{ height, borderRadius: height, backgroundColor: colors.muted, overflow: 'hidden' }}
    >
      <View style={{ width: `${share * 100}%`, height, borderRadius: height, backgroundColor: tones[tone].strong }} />
    </View>
  )
}

const styles = StyleSheet.create({
  notice: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, padding: 14 },
  noticeBody: { flex: 1, gap: 4 },
})
