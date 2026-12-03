import type { ScreenMeta } from 'vinta-prototype-lab'

import { HomeScreen } from '../../../src/views/home.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Quit', variantLabel: 'With live work', viewport: 'desktop' }

export default function Quit() {
  return <HomeScreen variant="quit" />
}
