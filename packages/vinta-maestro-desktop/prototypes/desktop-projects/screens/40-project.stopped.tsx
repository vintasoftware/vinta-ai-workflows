import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Stopped while open', viewport: 'desktop' }

export default function ProjectStopped() {
  return <ProjectScreen variant="stopped" />
}
