import type { ScreenMeta } from 'vinta-prototype-lab'

import { SettingsScreen } from '../../../src/views/settings.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Settings', variantLabel: 'Notifications blocked', viewport: 'desktop' }

export default function SettingsNotificationsDenied() {
  return <SettingsScreen variant="notifications-denied" />
}
