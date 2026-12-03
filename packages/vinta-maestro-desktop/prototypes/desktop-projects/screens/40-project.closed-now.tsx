import type { ScreenMeta } from 'vinta-prototype-lab'

import { ProjectScreen } from '../../../src/views/project.tsx'

export const screen: Partial<ScreenMeta> = { title: 'Project', variantLabel: 'Just closed', viewport: 'desktop' }

export default function ProjectClosedNow() {
  return <ProjectScreen variant="closed-now" />
}
