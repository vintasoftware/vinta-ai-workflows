import type { ScreenMeta } from 'vinta-prototype-lab'

import { NotificationsScreen } from '../../../src/views/system.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Notifications', variantLabel: 'Project, kind and ids', viewport: 'desktop' }

export default function Notifications() {
  return <NotificationsScreen />
}
