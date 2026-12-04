/**
 * Type, on the platform's own faces (SF Pro, Roboto) at the platform's text-style sizes, so Dynamic
 * Type and the system's font scaling apply. Colours come from the theme by name.
 */
import type { ReactNode } from 'react'
import { Platform, Text as RNText, type TextProps, type TextStyle } from 'react-native'

import { useTheme } from '../theme'

/** Monospace on both platforms: Menlo is iOS-only. */
export const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' })

const VARIANTS = {
  largeTitle: { fontSize: 32, lineHeight: 38, fontWeight: '700', letterSpacing: -0.4 },
  title: { fontSize: 22, lineHeight: 28, fontWeight: '700', letterSpacing: -0.2 },
  title3: { fontSize: 20, lineHeight: 25, fontWeight: '600' },
  headline: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  body: { fontSize: 17, lineHeight: 23 },
  callout: { fontSize: 16, lineHeight: 21 },
  subhead: { fontSize: 15, lineHeight: 20 },
  footnote: { fontSize: 13, lineHeight: 18 },
  caption: { fontSize: 12, lineHeight: 16 },
  overline: { fontSize: 13, lineHeight: 18, fontWeight: '500', letterSpacing: 0.4, textTransform: 'uppercase' },
  mono: { fontSize: 13, lineHeight: 18, fontFamily: MONO },
} as const satisfies Record<string, TextStyle>

export type TextVariant = keyof typeof VARIANTS
export type TextColor = 'foreground' | 'muted' | 'primary' | 'destructive' | 'onPrimary' | 'accent'

export interface AppTextProps extends TextProps {
  readonly variant?: TextVariant
  readonly color?: TextColor
  readonly weight?: TextStyle['fontWeight']
  readonly align?: TextStyle['textAlign']
}

export function Text({ variant = 'body', color = 'foreground', weight, align, style, ...props }: AppTextProps) {
  const { colors } = useTheme()
  const tint: Record<TextColor, string> = {
    foreground: colors.foreground,
    muted: colors.mutedForeground,
    primary: colors.primary,
    destructive: colors.destructive,
    onPrimary: colors.primaryForeground,
    accent: colors.accentForeground,
  }
  return (
    <RNText
      {...props}
      style={[
        VARIANTS[variant],
        { color: tint[color] },
        weight !== undefined && { fontWeight: weight },
        align !== undefined && { textAlign: align },
        style,
      ]}
    />
  )
}

/**
 * A command or flag inside running text, in the monospace face. Android's system font joins `--`
 * into a dash, which would print a flag nobody can type.
 */
export function Code({ children }: { readonly children: ReactNode }) {
  return <RNText style={{ fontFamily: MONO }}>{children}</RNText>
}
