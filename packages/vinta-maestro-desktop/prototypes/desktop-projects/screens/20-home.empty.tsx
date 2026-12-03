import type { ScreenMeta } from 'vinta-prototype-lab'

import { HomeScreen } from '../../../src/views/home.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Waiting on you', variantLabel: 'Nothing waiting', viewport: 'desktop' }

export default function HomeEmpty() {
  return <HomeScreen variant="empty" />
}
