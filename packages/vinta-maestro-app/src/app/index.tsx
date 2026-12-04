import { Redirect } from 'expo-router'
import { View } from 'react-native'

import { useDaemons } from '@/daemons/store'
import { useTheme } from '@/theme'

/** First paired daemon: the tabs. Nothing paired yet: discovery. */
export default function Index() {
  const { ready, daemons } = useDaemons()
  const { colors } = useTheme()
  if (!ready) return <View style={{ flex: 1, backgroundColor: colors.background }} />
  return <Redirect href={daemons.length === 0 ? '/welcome' : '/inbox'} />
}
