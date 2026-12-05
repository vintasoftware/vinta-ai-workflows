/**
 * Touch controls in the design system's colours. Every control a thumb hits is at least 44 pt
 * tall (Apple's minimum; Android's 48 dp is met by the hit slop), and a screen's primary action is
 * 50 pt. Tones are the design system's fixed vocabulary: idle, active, wait, attention, ok, error.
 */
import * as Haptics from 'expo-haptics'
import { useEffect, useRef, type ReactNode } from 'react'
import { ActivityIndicator, Animated, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'

import { useTheme, type Tone } from '../theme'
import { Icon, type IconName } from './icon'
import { Text } from './text'

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'destructive'

export interface ButtonProps {
  readonly title: string
  readonly onPress?: () => void
  readonly variant?: ButtonVariant
  readonly size?: 'lg' | 'md' | 'sm'
  readonly icon?: IconName
  readonly disabled?: boolean
  readonly loading?: boolean
  readonly style?: StyleProp<ViewStyle>
  /** Grows to fill a row. */
  readonly flex?: boolean
  /** For a title someone else wrote, such as an answer to pick: it wraps and the button grows, instead of one line cut short. */
  readonly wrap?: boolean
  readonly accessibilityHint?: string
  readonly testID?: string
}

export function Button({ title, onPress, variant = 'primary', size = 'md', icon, disabled = false, loading = false, style, flex = false, wrap = false, accessibilityHint, testID }: ButtonProps) {
  const { colors, radius } = useTheme()
  const palette: Record<ButtonVariant, { bg: string; fg: string; border?: string }> = {
    primary: { bg: colors.primary, fg: colors.primaryForeground },
    secondary: { bg: colors.secondary, fg: colors.secondaryForeground },
    outline: { bg: 'transparent', fg: colors.foreground, border: colors.border },
    ghost: { bg: 'transparent', fg: colors.primary },
    destructive: { bg: colors.destructive, fg: colors.destructiveForeground },
  }
  const { bg, fg, border } = palette[variant]
  const height = size === 'lg' ? 50 : size === 'md' ? 44 : 36
  const inactive = disabled || loading
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: inactive, busy: loading }}
      disabled={inactive}
      hitSlop={size === 'sm' ? 6 : 2}
      onPress={() => {
        if (variant === 'primary' || variant === 'destructive') void Haptics.selectionAsync().catch(() => {})
        onPress?.()
      }}
      style={({ pressed }) => [
        styles.button,
        wrap ? { minHeight: height, paddingVertical: 10 } : { height },
        {
          backgroundColor: bg,
          borderRadius: size === 'lg' ? radius + 4 : radius,
          paddingHorizontal: size === 'sm' ? 12 : 18,
          opacity: inactive ? 0.45 : pressed ? 0.75 : 1,
        },
        border !== undefined && { borderWidth: StyleSheet.hairlineWidth * 2, borderColor: border },
        flex && { flex: 1 },
        style,
      ]}
    >
      {loading ? <ActivityIndicator color={fg} /> : icon !== undefined ? <Icon name={icon} size={18} color={fg} /> : null}
      <Text variant={size === 'lg' ? 'headline' : 'subhead'} weight="600" align={wrap ? 'center' : undefined} style={[{ color: fg }, wrap && { flexShrink: 1 }]} numberOfLines={wrap ? undefined : 1}>
        {title}
      </Text>
    </Pressable>
  )
}

/** A 44 pt round icon button, for a header or a composer. Always labelled for VoiceOver/TalkBack. */
export function IconButton({ icon, label, onPress, disabled = false, tint, filled = false }: { readonly icon: IconName; readonly label: string; readonly onPress?: () => void; readonly disabled?: boolean; readonly tint?: string; readonly filled?: boolean }) {
  const { colors } = useTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => [
        styles.icon,
        filled && { backgroundColor: colors.primary },
        { opacity: disabled ? 0.4 : pressed ? 0.6 : 1 },
      ]}
    >
      <Icon name={icon} size={filled ? 18 : 22} color={filled ? colors.primaryForeground : (tint ?? colors.primary)} />
    </Pressable>
  )
}

export function Badge({ tone, label, style }: { readonly tone: Tone; readonly label: string; readonly style?: StyleProp<ViewStyle> }) {
  const { tones } = useTheme()
  return (
    <View style={[styles.badge, { backgroundColor: tones[tone].soft }, style]}>
      <Text variant="caption" weight="600" style={{ color: tones[tone].foreground }} numberOfLines={1}>
        {label}
      </Text>
    </View>
  )
}

/** A status dot; `pulse` for something live. */
export function ToneDot({ tone, pulse = false, size = 10 }: { readonly tone: Tone; readonly pulse?: boolean; readonly size?: number }) {
  const { tones } = useTheme()
  const scale = useRef(new Animated.Value(1)).current
  useEffect(() => {
    if (!pulse) return
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(scale, { toValue: 1.8, duration: 900, useNativeDriver: true }),
        Animated.timing(scale, { toValue: 1, duration: 0, useNativeDriver: true }),
      ]),
    )
    loop.start()
    return () => loop.stop()
  }, [pulse, scale])
  return (
    <View style={{ width: size, height: size }} accessibilityElementsHidden importantForAccessibility="no">
      {pulse && (
        <Animated.View
          style={[StyleSheet.absoluteFill, { borderRadius: size, backgroundColor: tones[tone].strong, opacity: 0.35, transform: [{ scale }] }]}
        />
      )}
      <View style={{ width: size, height: size, borderRadius: size, backgroundColor: tones[tone].strong }} />
    </View>
  )
}

/** A segmented control. Each segment is at least 44 pt tall. */
export function Segments<T extends string>({ value, items, onChange }: { readonly value: T; readonly items: readonly { id: T; label: string; count?: number }[]; readonly onChange: (id: T) => void }) {
  const { colors, tones, radius } = useTheme()
  return (
    <View style={[styles.segments, { backgroundColor: colors.muted, borderRadius: radius + 2 }]} accessibilityRole="tablist">
      {items.map((item) => {
        const on = item.id === value
        return (
          <Pressable
            key={item.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            onPress={() => onChange(item.id)}
            style={[styles.segment, { borderRadius: radius }, on && { backgroundColor: colors.card }]}
          >
            <Text variant="footnote" weight="600" color={on ? 'foreground' : 'muted'} numberOfLines={1}>
              {item.label}
            </Text>
            {item.count !== undefined && item.count > 0 && (
              <View style={[styles.count, { backgroundColor: tones.attention.soft }]}>
                <Text variant="caption" style={{ color: tones.attention.foreground }}>
                  {item.count}
                </Text>
              </View>
            )}
          </Pressable>
        )
      })}
    </View>
  )
}

/** A pill-shaped choice, for filters and option chips. */
export function Chip({ label, selected = false, onPress, leading }: { readonly label: string; readonly selected?: boolean; readonly onPress?: () => void; readonly leading?: ReactNode }) {
  const { colors } = useTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.chip,
        { borderColor: selected ? colors.primary : colors.border, backgroundColor: selected ? colors.accent : colors.card, opacity: pressed ? 0.7 : 1 },
      ]}
    >
      {leading}
      <Text variant="footnote" weight="500" color={selected ? 'accent' : 'foreground'}>
        {label}
      </Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  button: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  icon: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  badge: { height: 24, paddingHorizontal: 9, borderRadius: 12, alignItems: 'center', justifyContent: 'center', alignSelf: 'flex-start' },
  segments: { flexDirection: 'row', padding: 3, gap: 3 },
  segment: { flex: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 8 },
  count: { minWidth: 20, paddingHorizontal: 5, borderRadius: 10, alignItems: 'center' },
  chip: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, borderRadius: 22, borderWidth: 1 },
})
