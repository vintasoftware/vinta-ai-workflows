import type { ScreenMeta } from 'vinta-prototype-lab'

import { HomeScreen } from '../../../src/views/home.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Waiting on you', variantLabel: 'A project\'s maestro stopped', viewport: 'desktop' }

export default function HomeProjectUnreachable() {
  return <HomeScreen variant="project-unreachable" />
}
