import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DarkTheme, DefaultTheme, Stack, ThemeProvider as NavigationTheme } from 'expo-router'
import { StatusBar } from 'expo-status-bar'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { AppState, Platform } from 'react-native'

import { MaestroProvider } from '@/api/maestro'
import { DaemonsProvider } from '@/daemons/store'
import { AttentionNotifier } from '@/inbox/notify'
import { ThemeProvider, useTheme } from '@/theme'

// Reads refresh when the app returns to the front, as a browser tab does on focus.
function useAppFocus() {
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (Platform.OS !== 'web') focusManager.setFocused(state === 'active')
    })
    return () => sub.remove()
  }, [])
}

function Navigation({ children }: { readonly children: ReactNode }) {
  const { name, colors } = useTheme()
  const base = name === 'dark' ? DarkTheme : DefaultTheme
  const theme = useMemo(
    () => ({
      ...base,
      colors: {
        ...base.colors,
        primary: colors.primary,
        background: colors.background,
        card: colors.background,
        text: colors.foreground,
        border: colors.border,
        notification: colors.destructive,
      },
    }),
    [base, colors],
  )
  return (
    <NavigationTheme value={theme}>
      <StatusBar style={name === 'dark' ? 'light' : 'dark'} />
      {children}
    </NavigationTheme>
  )
}

export default function RootLayout() {
  useAppFocus()
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, gcTime: 10 * 60_000, networkMode: 'offlineFirst' } } }),
  )
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <DaemonsProvider>
          <MaestroProvider>
            <Navigation>
              <AttentionNotifier />
              <Stack screenOptions={{ headerShown: false }}>
                <Stack.Screen name="index" />
                <Stack.Screen name="(tabs)" />
                <Stack.Screen name="welcome" options={{ gestureEnabled: false }} />
                <Stack.Screen name="pair" options={{ presentation: 'modal' }} />
                <Stack.Screen name="add-address" options={{ presentation: 'modal' }} />
              </Stack>
            </Navigation>
          </MaestroProvider>
        </DaemonsProvider>
      </ThemeProvider>
    </QueryClientProvider>
  )
}
