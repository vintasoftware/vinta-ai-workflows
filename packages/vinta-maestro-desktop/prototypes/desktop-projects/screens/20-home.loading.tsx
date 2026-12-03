import type { ScreenMeta } from 'vinta-prototype-lab'

import { HomeScreen } from '../../../src/views/home.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Waiting on you', variantLabel: 'Loading', viewport: 'desktop' }

export default function HomeLoading() {
  return <HomeScreen variant="loading" />
}
