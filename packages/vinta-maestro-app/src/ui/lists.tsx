/**
 * Inset grouped lists: a card per group with hairlines between rows, the platform's settings look
 * in the design system's colours. A row is at least 56 pt so a two-line row is an easy target.
 */
import { Children, Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { Animated, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'

import { useTheme } from '../theme'
import { Icon } from './icon'
import { Text } from './text'

export function Group({ title, footer, children, style }: { readonly title?: string; readonly footer?: ReactNode; readonly children: ReactNode; readonly style?: StyleProp<ViewStyle> }) {
  const { colors, radius } = useTheme()
  const rows = Children.toArray(children).filter(Boolean)
  return (
    <View style={[styles.group, style]}>
      {title !== undefined && (
        <Text variant="overline" color="muted" style={styles.groupTitle} accessibilityRole="header">
          {title}
        </Text>
      )}
      <View style={[styles.card, { backgroundColor: colors.card, borderRadius: radius + 4, borderColor: colors.border }]}>
        {rows.map((row, i) => (
          <Fragment key={i}>
            {i > 0 && <View style={[styles.hairline, { backgroundColor: colors.border }]} />}
            {row}
          </Fragment>
        ))}
      </View>
      {footer !== undefined && (typeof footer === 'string' ? <Text variant="footnote" color="muted" style={styles.groupTitle}>{footer}</Text> : footer)}
    </View>
  )
}

export interface RowProps {
  readonly title: ReactNode
  readonly subtitle?: ReactNode
  readonly leading?: ReactNode
  /** A badge or a time. Beside the text on a wide row, under it on a narrow one. */
  readonly trailing?: ReactNode
  readonly onPress?: () => void
  readonly selected?: boolean
  readonly chevron?: boolean
  readonly accessibilityLabel?: string
  readonly testID?: string
}

export function Row({ title, subtitle, leading, trailing, onPress, selected = false, chevron = true, accessibilityLabel, testID }: RowProps) {
  const { colors } = useTheme()
  const [wide, setWide] = useState(true)
  const body = (
    <>
      {leading !== undefined && <View style={styles.leading}>{leading}</View>}
      <View style={styles.text}>
        {typeof title === 'string' ? (
          <Text variant="subhead" weight="600" numberOfLines={2}>
            {title}
          </Text>
        ) : (
          title
        )}
        {subtitle !== undefined &&
          (typeof subtitle === 'string' ? (
            <Text variant="footnote" color="muted" numberOfLines={2}>
              {subtitle}
            </Text>
          ) : (
            subtitle
          ))}
        {!wide && trailing !== undefined && <View style={styles.trailingUnder}>{trailing}</View>}
      </View>
      {wide && trailing !== undefined && <View style={styles.trailing}>{trailing}</View>}
      {onPress !== undefined && chevron && <Icon name="chevronRight" size={14} color={colors.mutedForeground} />}
    </>
  )
  const style = [styles.row, selected && { backgroundColor: colors.accent }]
  const onLayout = (e: { nativeEvent: { layout: { width: number } } }) => setWide(e.nativeEvent.layout.width >= 340)
  if (onPress === undefined) {
    return (
      <View style={style} onLayout={onLayout} accessible accessibilityLabel={accessibilityLabel} testID={testID}>
        {body}
      </View>
    )
  }
  return (
    <Pressable
      testID={testID}
      onLayout={onLayout}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      style={({ pressed }) => [style, pressed && { backgroundColor: colors.accent }]}
    >
      {body}
    </Pressable>
  )
}

/** The shape of what is loading, never a spinner alone. */
export function SkeletonRows({ count = 4 }: { readonly count?: number }) {
  const { colors } = useTheme()
  const opacity = useRef(new Animated.Value(0.5)).current
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 1, duration: 700, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0.5, duration: 700, useNativeDriver: true }),
      ]),
    )
    loop.start()
    return () => loop.stop()
  }, [opacity])
  return (
    <Animated.View style={{ opacity, gap: 16, paddingVertical: 8 }} accessibilityLabel="Loading" accessibilityRole="progressbar">
      {Array.from({ length: count }, (_, i) => (
        <View key={i} style={styles.skeletonRow}>
          <View style={[styles.skeletonDot, { backgroundColor: colors.muted }]} />
          <View style={{ flex: 1, gap: 8 }}>
            <View style={[styles.skeletonLine, { width: '60%', backgroundColor: colors.muted }]} />
            <View style={[styles.skeletonLine, { width: '85%', height: 10, backgroundColor: colors.muted }]} />
          </View>
        </View>
      ))}
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  group: { gap: 6 },
  groupTitle: { paddingHorizontal: 16 },
  card: { overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth },
  hairline: { height: StyleSheet.hairlineWidth, marginLeft: 16 },
  row: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  leading: { alignItems: 'center', justifyContent: 'center' },
  text: { flex: 1, minWidth: 0, gap: 2 },
  // Capped, so a long value (an address, a model id) wraps inside it instead of squeezing the title to nothing.
  trailing: { flexShrink: 0, maxWidth: '60%', flexDirection: 'row', alignItems: 'center', gap: 8 },
  trailingUnder: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingTop: 4 },
  skeletonRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16 },
  skeletonDot: { width: 36, height: 36, borderRadius: 18 },
  skeletonLine: { height: 14, borderRadius: 7 },
})
