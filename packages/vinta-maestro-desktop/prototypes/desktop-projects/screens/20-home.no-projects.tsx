import type { ScreenMeta } from 'vinta-prototype-lab'

import { HomeScreen } from '../../../src/views/home.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Waiting on you', variantLabel: 'No projects', viewport: 'desktop' }

export default function HomeNoProjects() {
  return <HomeScreen variant="no-projects" />
}
