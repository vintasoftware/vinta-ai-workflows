import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Couldn\'t start', viewport: 'desktop' }

export default function ProjectFailed() {
  return <ProjectScreen variant="failed" />
}
