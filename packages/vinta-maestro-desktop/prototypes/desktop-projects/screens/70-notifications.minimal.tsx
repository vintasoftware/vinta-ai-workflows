import type { ScreenMeta } from 'vinta-prototype-lab'

import { NotificationsScreen } from '../../../src/views/system.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Notifications', variantLabel: 'Kind and a count', viewport: 'desktop' }

export default function NotificationsMinimal() {
  return <NotificationsScreen variant="minimal" />
}
