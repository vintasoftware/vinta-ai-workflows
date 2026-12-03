import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Closed, a run still going', viewport: 'desktop' }

export default function ProjectClosed() {
  return <ProjectScreen variant="closed" />
}
