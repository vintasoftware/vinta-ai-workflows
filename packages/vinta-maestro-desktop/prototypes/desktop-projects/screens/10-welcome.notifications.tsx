import type { ScreenMeta } from 'vinta-prototype-lab'

import { WelcomeScreen } from '../../../src/views/welcome.tsx'

export const screen: Partial<ScreenMeta> = { title: 'First launch', variantLabel: 'Notification ask', viewport: 'desktop' }

export default function WelcomeNotifications() {
  return <WelcomeScreen variant="notifications" />
}
