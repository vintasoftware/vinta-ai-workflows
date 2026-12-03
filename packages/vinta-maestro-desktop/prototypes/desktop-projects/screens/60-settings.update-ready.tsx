import type { ScreenMeta } from 'vinta-prototype-lab'

import { SettingsScreen } from '../../../src/views/settings.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Settings', variantLabel: 'Update downloaded', viewport: 'desktop' }

export default function SettingsUpdateReady() {
  return <SettingsScreen variant="update-ready" />
}
