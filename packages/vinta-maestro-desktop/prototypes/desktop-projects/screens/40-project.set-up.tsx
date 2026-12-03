import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Just set up', viewport: 'desktop' }

export default function ProjectSetUp() {
  return <ProjectScreen variant="set-up" />
}
