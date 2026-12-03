import type { ScreenMeta } from 'vinta-prototype-lab'

import { HomeScreen } from '../../../src/views/home.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Waiting on you', variantLabel: 'After removing a project', viewport: 'desktop' }

export default function HomeProjectRemoved() {
  return <HomeScreen variant="project-removed" />
}
