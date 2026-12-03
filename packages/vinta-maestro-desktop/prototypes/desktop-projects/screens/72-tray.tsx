import type { ScreenMeta } from 'vinta-prototype-lab'

import { TrayScreen } from '../../../src/views/system.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Tray menu', variantLabel: 'Items waiting', viewport: 'desktop' }

export default function Tray() {
  return <TrayScreen />
}
