import type { ScreenMeta } from 'vinta-prototype-lab'

import { SettingsScreen } from '../../../src/views/settings.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Settings', variantLabel: 'Default', viewport: 'desktop' }

export default function Settings() {
  return <SettingsScreen />
}
