import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Menu open', viewport: 'desktop' }

export default function ProjectMenu() {
  return <ProjectScreen variant="menu" />
}
