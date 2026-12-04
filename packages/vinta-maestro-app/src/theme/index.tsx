/**
 * Light and dark, from the design system's tokens (see tokens.ts, generated).
 *
 * The app follows the system appearance unless the person picked one in Settings. The choice is a
 * per-device convenience, kept in the keychain store with everything else the app persists, and a
 * failed read falls back to the system.
 */
import * as SecureStore from 'expo-secure-store'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useColorScheme } from 'react-native'

import { tokens, type ThemeName, type Tone } from './tokens'

export type { Tone } from './tokens'
export type Appearance = 'system' | ThemeName

const KEY = 'maestro.appearance'

export interface Theme {
  readonly name: ThemeName
  readonly colors: (typeof tokens)['light']['colors'] | (typeof tokens)['dark']['colors']
  readonly tones: Record<Tone, { readonly strong: string; readonly soft: string; readonly foreground: string }>
  readonly radius: number
  readonly appearance: Appearance
  readonly setAppearance: (appearance: Appearance) => void
}

const ThemeContext = createContext<Theme | null>(null)

export function ThemeProvider({ children }: { children: ReactNode }) {
  const system = useColorScheme()
  const [appearance, setAppearanceState] = useState<Appearance>('system')

  useEffect(() => {
    SecureStore.getItemAsync(KEY)
      .then((value) => {
        if (value === 'light' || value === 'dark' || value === 'system') setAppearanceState(value)
      })
      .catch(() => {})
  }, [])

  const theme = useMemo<Theme>(() => {
    const name: ThemeName = appearance === 'system' ? (system === 'dark' ? 'dark' : 'light') : appearance
    return {
      name,
      colors: tokens[name].colors,
      tones: tokens[name].tones,
      radius: tokens.radius,
      appearance,
      setAppearance(next) {
        setAppearanceState(next)
        SecureStore.setItemAsync(KEY, next).catch(() => {})
      },
    }
  }, [appearance, system])

  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>
}

export function useTheme(): Theme {
  const theme = useContext(ThemeContext)
  if (theme === null) throw new Error('useTheme outside ThemeProvider')
  return theme
}
