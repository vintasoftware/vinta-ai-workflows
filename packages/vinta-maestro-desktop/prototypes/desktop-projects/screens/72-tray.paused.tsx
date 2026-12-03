import type { ScreenMeta } from 'vinta-prototype-lab'

import { TrayScreen } from '../../../src/views/system.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Tray menu', variantLabel: 'Notifications paused', viewport: 'desktop' }

export default function TrayPaused() {
  return <TrayScreen variant="paused" />
}
